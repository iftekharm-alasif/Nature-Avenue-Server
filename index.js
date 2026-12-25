require("dotenv").config();

const express = require("express");
const cors = require("cors");
const multer = require("multer");
const { MongoClient, ServerApiVersion, ObjectId } = require("mongodb");
const { verifyToken, verifyRole } = require("./middleware/verifyToken");

// ==================================================
// 1. APP CONFIGURATION
// ==================================================

const app = express();
const port = process.env.PORT || 5000;

app.use(cors());
app.use(express.json({ limit: "10mb" }));

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 5 * 1024 * 1024 },
  fileFilter: (req, file, cb) => {
    const allowedTypes = ["image/jpeg", "image/png", "image/webp"];

    if (!allowedTypes.includes(file.mimetype)) {
      return cb(new Error("Only JPG, PNG and WEBP images are allowed."));
    }

    cb(null, true);
  },
});

// ==================================================
// 2. MONGODB CONFIGURATION
// ==================================================

if (!process.env.MONGODB_URL) {
  throw new Error("MONGODB_URL is missing from environment variables.");
}

const client = new MongoClient(process.env.MONGODB_URL, {
  serverApi: {
    version: ServerApiVersion.v1,
    strict: true,
    deprecationErrors: true,
  },
});

// ==================================================
// 3. COMMON HELPERS
// ==================================================

const isValidObjectId = (id) => ObjectId.isValid(id);

const normalizeArray = (value) => {
  if (!value) return [];
  return Array.isArray(value) ? value : [value];
};

const isValidHttpUrl = (value) => {
  try {
    const url = new URL(value);
    return ["http:", "https:"].includes(url.protocol);
  } catch {
    return false;
  }
};

const calculateDiscountPrice = (price, discount) => {
  if (discount <= 0) return null;
  return Number((price - (price * discount) / 100).toFixed(2));
};

const validateProductData = (data) => {
  const {
    name,
    category,
    price,
    discount,
    unit,
    availability,
    shortDescription,
  } = data;

  if (
    typeof name !== "string" ||
    !name.trim() ||
    typeof category !== "string" ||
    !category.trim() ||
    price === undefined ||
    price === "" ||
    typeof unit !== "string" ||
    !unit.trim() ||
    typeof shortDescription !== "string" ||
    !shortDescription.trim()
  ) {
    return {
      valid: false,
      message: "Please fill in all required fields.",
    };
  }

  if (availability !== "true" && availability !== "false") {
    return {
      valid: false,
      message: "Availability must be either true or false.",
    };
  }

  const regularPrice = Number(price);
  const discountPercentage = Number(discount || 0);

  if (
    !Number.isFinite(regularPrice) ||
    regularPrice <= 0 ||
    !Number.isFinite(discountPercentage) ||
    discountPercentage < 0 ||
    discountPercentage > 100
  ) {
    return {
      valid: false,
      message: "Please provide a valid price and discount.",
    };
  }

  return {
    valid: true,
    regularPrice,
    discountPercentage,
    availability: availability === "true",
  };
};

// ==================================================
// 4. IMAGE UPLOAD - IMGBB
// ==================================================

async function uploadToImgBB(image) {
  if (!process.env.IMGBB_API_KEY) {
    throw new Error("ImgBB API key is missing.");
  }

  const formData = new FormData();
  formData.append("image", image);

  const response = await fetch(
    `https://api.imgbb.com/1/upload?key=${process.env.IMGBB_API_KEY}`,
    {
      method: "POST",
      body: formData,
    },
  );

  const result = await response.json();

  if (!response.ok || !result.success) {
    throw new Error(result.error?.message || "ImgBB upload failed.");
  }

  return result.data.url;
}

// ==================================================
// 5. DATABASE INITIALIZATION
// ==================================================

async function run() {
  try {
    await client.connect();

    const db = client.db("NatureAvenue");

    const productsCollection = db.collection("products");
    const usersCollection = db.collection("user");
    const storesCollection = db.collection("stores");
    const ordersCollection = db.collection("orders");
    const transactionsCollection = db.collection("transactions");
    const reviewsCollection = db.collection("reviews");

    console.log("MongoDB Connected Successfully!");

    // --------------------------------------------------
    // 5.1 MIGRATE OLD PRODUCTS
    // --------------------------------------------------

    // Existing products without approvalStatus are approved.
    await productsCollection.updateMany(
      { approvalStatus: { $exists: false } },
      {
        $set: {
          approvalStatus: "approved",
          adminNote: "",
          approvedAt: new Date(),
          approvedBy: null,
        },
      },
    );

    console.log("Product approval migration completed.");

    // --------------------------------------------------
    // 5.2 PROFILE IMAGE HELPER
    // --------------------------------------------------

    async function saveProfileImage(userId, imageUrl) {
      const conditions = [{ id: userId }, { _id: userId }];

      if (ObjectId.isValid(userId)) {
        conditions.push({ _id: new ObjectId(userId) });
      }

      const result = await usersCollection.updateOne(
        { $or: conditions },
        {
          $set: {
            image: imageUrl,
            updatedAt: new Date(),
          },
        },
      );

      if (result.matchedCount === 0) {
        throw new Error("User not found in Better Auth database.");
      }

      return imageUrl;
    }

    // --------------------------------------------------
    // 5.3 STORE MANAGER HELPER
    // --------------------------------------------------

    async function getAssignedStore(managerId) {
      return storesCollection.findOne({ managerId });
    }

    // --------------------------------------------------
    // 5.4 PRODUCT IMAGE HELPER
    // --------------------------------------------------

    async function processProductImages({
      uploadedFiles = [],
      imageUrls = [],
      retainedImages = [],
    }) {
      const totalImages =
        uploadedFiles.length + imageUrls.length + retainedImages.length;

      if (totalImages > 5) {
        throw new Error("Maximum 5 images are allowed per product.");
      }

      const uploadedImageUrls = [];

      for (const file of uploadedFiles) {
        const imageUrl = await uploadToImgBB(file.buffer.toString("base64"));
        uploadedImageUrls.push(imageUrl);
      }

      for (const imageLink of imageUrls) {
        if (
          typeof imageLink !== "string" ||
          !isValidHttpUrl(imageLink.trim())
        ) {
          throw new Error("Please provide valid HTTP or HTTPS image URLs.");
        }

        const imageUrl = await uploadToImgBB(imageLink.trim());
        uploadedImageUrls.push(imageUrl);
      }

      return [...retainedImages, ...uploadedImageUrls];
    }

    // --------------------------------------------------
    // 5.5 REVIEW HELPER
    // --------------------------------------------------

    async function updateProductRating(productId) {
      const result = await reviewsCollection
        .aggregate([
          { $match: { productId } },
          {
            $group: {
              _id: null,
              averageRating: { $avg: "$rating" },
              reviewCount: { $sum: 1 },
            },
          },
        ])
        .toArray();

      const averageRating = result[0]
        ? Number(result[0].averageRating.toFixed(1))
        : 0;

      const reviewCount = result[0]?.reviewCount || 0;

      await productsCollection.updateOne(
        { _id: new ObjectId(productId) },
        {
          $set: {
            rating: averageRating,
            reviewCount,
            updatedAt: new Date(),
          },
        },
      );
    }

    // --------------------------------------------------
    // 5.6 DATABASE INDEXES
    // --------------------------------------------------

    await reviewsCollection.createIndex(
      { customerId: 1, productId: 1 },
      { unique: true },
    );

    await reviewsCollection.createIndex({ productId: 1 });
    await reviewsCollection.createIndex({ createdAt: -1 });

    // ==================================================
    // 6. ROOT ROUTE
    // ==================================================

    app.get("/", (req, res) => {
      res.status(200).send("Nature Avenue CRUD server is running!");
    });

    // ==================================================
    // 7. CUSTOMER ROUTES
    // ==================================================

    // GET CUSTOMER ORDERS

    app.get(
      "/customer/orders",
      verifyToken,
      verifyRole("customer"),
      async (req, res) => {
        try {
          const orders = await ordersCollection
            .find({ customerId: req.user.id })
            .sort({ createdAt: -1 })
            .toArray();

          res.status(200).json({
            success: true,
            orders,
          });
        } catch (error) {
          console.error("CUSTOMER ORDERS ERROR:", error);

          res.status(500).json({
            success: false,
            message: "Failed to fetch your orders.",
          });
        }
      },
    );

    // CANCEL CUSTOMER ORDER

    app.patch(
      "/customer/orders/:id/cancel",
      verifyToken,
      verifyRole("customer"),
      async (req, res) => {
        try {
          const { id } = req.params;

          if (!isValidObjectId(id)) {
            return res.status(400).json({
              success: false,
              message: "Invalid order ID.",
            });
          }

          const result = await ordersCollection.updateOne(
            {
              _id: new ObjectId(id),
              customerId: req.user.id,
              status: "pending",
            },
            {
              $set: {
                status: "cancel",
                updatedAt: new Date(),
              },
            },
          );

          if (result.matchedCount === 0) {
            return res.status(404).json({
              success: false,
              message: "Order not found or can no longer be cancelled.",
            });
          }

          res.status(200).json({
            success: true,
            message: "Order cancelled successfully.",
          });
        } catch (error) {
          console.error("CANCEL ORDER ERROR:", error);

          res.status(500).json({
            success: false,
            message: "Failed to cancel order.",
          });
        }
      },
    );

    // ==================================================
    // 8. STORE MANAGER PRODUCT ROUTES
    // MULTIPLE STORE SUPPORT
    // ==================================================

    // ADD PRODUCT
    app.post(
      "/manager/products",
      verifyToken,
      verifyRole("store_manager"),
      upload.array("images", 5),
      async (req, res) => {
        try {
          const {
            name,
            category,
            price,
            discount,
            unit,
            availability,
            shortDescription,
            description,
            storeId,
          } = req.body;

          const validation = validateProductData({
            name,
            category,
            price,
            discount,
            unit,
            availability,
            shortDescription,
          });

          if (!validation.valid) {
            return res.status(400).json({
              success: false,
              message: validation.message,
            });
          }

          // Validate selected store
          if (!storeId || !isValidObjectId(storeId)) {
            return res.status(400).json({
              success: false,
              message: "Please select a valid store.",
            });
          }

          // Verify store ownership
          const selectedStore = await storesCollection.findOne({
            _id: new ObjectId(storeId),
            managerId: req.user.id,
          });

          if (!selectedStore) {
            return res.status(403).json({
              success: false,
              message: "You cannot add products to this store.",
            });
          }

          const { regularPrice, discountPercentage } = validation;

          const imageUrls = normalizeArray(req.body.imageUrls);
          const uploadedFiles = req.files || [];

          if (uploadedFiles.length + imageUrls.length === 0) {
            return res.status(400).json({
              success: false,
              message: "Please upload at least one product image.",
            });
          }

          if (uploadedFiles.length + imageUrls.length > 5) {
            return res.status(400).json({
              success: false,
              message: "Maximum 5 images are allowed per product.",
            });
          }

          const finalImages = await processProductImages({
            uploadedFiles,
            imageUrls,
          });

          const discountPrice = calculateDiscountPrice(
            regularPrice,
            discountPercentage,
          );

          const newProduct = {
            name: name.trim(),
            image: finalImages[0],
            images: finalImages,
            rating: 0,
            reviewCount: 0,
            category: category.trim(),
            discount: discountPercentage,

            // Selected store information
            storeName: selectedStore.storeName || selectedStore.name,
            storeId: selectedStore._id,
            managerId: req.user.id,

            price: regularPrice,
            discountPrice,
            unit: unit.trim(),
            availability: validation.availability,
            stock: 0,
            shortDescription: shortDescription.trim(),
            description: description?.trim() || "",

            // Approval system
            approvalStatus: "pending",
            adminNote: "",
            approvedAt: null,
            approvedBy: null,

            createdAt: new Date(),
            updatedAt: new Date(),
          };

          const result = await productsCollection.insertOne(newProduct);

          res.status(201).json({
            success: true,
            message: "Product submitted for admin approval.",
            product: {
              ...newProduct,
              _id: result.insertedId,
            },
          });
        } catch (error) {
          console.error("ADD PRODUCT ERROR:", error);

          res.status(500).json({
            success: false,
            message: error.message || "Failed to add product.",
          });
        }
      },
    );

    // GET ALL MANAGER PRODUCTS
    // Optional query: ?storeId=STORE_ID
    app.get(
      "/manager/products",
      verifyToken,
      verifyRole("store_manager"),
      async (req, res) => {
        try {
          const { storeId } = req.query;

          const filter = {
            managerId: req.user.id,
          };

          // Filter by selected store if provided
          if (storeId) {
            if (!isValidObjectId(storeId)) {
              return res.status(400).json({
                success: false,
                message: "Invalid store ID.",
              });
            }

            const selectedStore = await storesCollection.findOne({
              _id: new ObjectId(storeId),
              managerId: req.user.id,
            });

            if (!selectedStore) {
              return res.status(403).json({
                success: false,
                message: "You cannot access this store.",
              });
            }

            filter.storeId = {
              $in: [new ObjectId(storeId), storeId],
            };
          }

          const products = await productsCollection
            .find(filter)
            .sort({ createdAt: -1 })
            .toArray();

          res.status(200).json({
            success: true,
            products,
          });
        } catch (error) {
          console.error("GET MANAGER PRODUCTS ERROR:", error);

          res.status(500).json({
            success: false,
            message: "Failed to fetch products.",
          });
        }
      },
    );

    // GET SINGLE MANAGER PRODUCT
    app.get(
      "/manager/products/:id",
      verifyToken,
      verifyRole("store_manager"),
      async (req, res) => {
        try {
          const { id } = req.params;

          if (!isValidObjectId(id)) {
            return res.status(400).json({
              success: false,
              message: "Invalid product ID.",
            });
          }

          const product = await productsCollection.findOne({
            _id: new ObjectId(id),
            managerId: req.user.id,
          });

          if (!product) {
            return res.status(404).json({
              success: false,
              message: "Product not found.",
            });
          }

          res.status(200).json({
            success: true,
            product,
          });
        } catch (error) {
          console.error("GET MANAGER PRODUCT ERROR:", error);

          res.status(500).json({
            success: false,
            message: "Failed to fetch product.",
          });
        }
      },
    );

    // UPDATE MANAGER PRODUCT
    app.patch(
      "/manager/products/:id",
      verifyToken,
      verifyRole("store_manager"),
      upload.array("images", 5),
      async (req, res) => {
        try {
          const { id } = req.params;

          if (!isValidObjectId(id)) {
            return res.status(400).json({
              success: false,
              message: "Invalid product ID.",
            });
          }

          const existingProduct = await productsCollection.findOne({
            _id: new ObjectId(id),
            managerId: req.user.id,
          });

          if (!existingProduct) {
            return res.status(404).json({
              success: false,
              message: "Product not found.",
            });
          }

          const {
            name,
            category,
            price,
            discount,
            unit,
            availability,
            shortDescription,
            description,
          } = req.body;

          const validation = validateProductData({
            name,
            category,
            price,
            discount,
            unit,
            availability,
            shortDescription,
          });

          if (!validation.valid) {
            return res.status(400).json({
              success: false,
              message: validation.message,
            });
          }

          const { regularPrice, discountPercentage } = validation;

          // Keep existing store unless another owned store is selected
          const requestedStoreId =
            req.body.storeId || existingProduct.storeId?.toString();

          if (!requestedStoreId || !isValidObjectId(requestedStoreId)) {
            return res.status(400).json({
              success: false,
              message: "Please select a valid store.",
            });
          }

          const selectedStore = await storesCollection.findOne({
            _id: new ObjectId(requestedStoreId),
            managerId: req.user.id,
          });

          if (!selectedStore) {
            return res.status(403).json({
              success: false,
              message: "You cannot move this product to that store.",
            });
          }

          const requestedRetainedImages = normalizeArray(
            req.body.existingImages,
          );

          const oldImages =
            existingProduct.images || [existingProduct.image].filter(Boolean);

          const retainedImages = requestedRetainedImages.filter((image) =>
            oldImages.includes(image),
          );

          const uploadedFiles = req.files || [];
          const imageUrls = normalizeArray(req.body.imageUrls);

          if (
            retainedImages.length + uploadedFiles.length + imageUrls.length >
            5
          ) {
            return res.status(400).json({
              success: false,
              message: "Maximum 5 images are allowed.",
            });
          }

          const finalImages = await processProductImages({
            uploadedFiles,
            imageUrls,
            retainedImages,
          });

          if (finalImages.length === 0) {
            return res.status(400).json({
              success: false,
              message: "At least one product image is required.",
            });
          }

          const discountPrice = calculateDiscountPrice(
            regularPrice,
            discountPercentage,
          );

          const updatedProduct = {
            name: name.trim(),
            image: finalImages[0],
            images: finalImages,
            category: category.trim(),

            // Store information
            storeName: selectedStore.storeName || selectedStore.name,
            storeId: selectedStore._id,

            price: regularPrice,
            discount: discountPercentage,
            discountPrice,
            unit: unit.trim(),
            availability: validation.availability,
            shortDescription: shortDescription.trim(),
            description: description?.trim() || "",

            // Editing requires admin re-approval
            approvalStatus: "pending",
            adminNote: "",
            approvedAt: null,
            approvedBy: null,

            updatedAt: new Date(),
          };

          await productsCollection.updateOne(
            {
              _id: new ObjectId(id),
              managerId: req.user.id,
            },
            {
              $set: updatedProduct,
            },
          );

          const savedProduct = await productsCollection.findOne({
            _id: new ObjectId(id),
            managerId: req.user.id,
          });

          res.status(200).json({
            success: true,
            message: "Product updated and submitted for re-approval.",
            product: savedProduct,
          });
        } catch (error) {
          console.error("UPDATE MANAGER PRODUCT ERROR:", error);

          res.status(500).json({
            success: false,
            message: error.message || "Failed to update product.",
          });
        }
      },
    );

    // DELETE MANAGER PRODUCT
    app.delete(
      "/manager/products/:id",
      verifyToken,
      verifyRole("store_manager"),
      async (req, res) => {
        try {
          const { id } = req.params;

          if (!isValidObjectId(id)) {
            return res.status(400).json({
              success: false,
              message: "Invalid product ID.",
            });
          }

          const result = await productsCollection.deleteOne({
            _id: new ObjectId(id),
            managerId: req.user.id,
          });

          if (result.deletedCount === 0) {
            return res.status(404).json({
              success: false,
              message:
                "Product not found or you are not authorized to delete it.",
            });
          }

          res.status(200).json({
            success: true,
            message: "Product deleted successfully.",
          });
        } catch (error) {
          console.error("DELETE MANAGER PRODUCT ERROR:", error);

          res.status(500).json({
            success: false,
            message: "Failed to delete product.",
          });
        }
      },
    );

    // ==================================================
    // 9. MANAGER STORE ROUTES
    // ==================================================

    // ==========================================
    // MANAGER MULTIPLE STORE MANAGEMENT
    // ==========================================

    const getManagerStores = async (managerId) => {
  return await storesCollection
    .find({ managerId })
    .sort({ createdAt: -1 })
    .toArray();
};

    // GET ALL MANAGER STORES
    app.get(
      "/manager/stores",
      verifyToken,
      verifyRole("store_manager"),
      async (req, res) => {
        try {
          const stores = await getManagerStores(req.user.id);

          const manager = await usersCollection.findOne({
            id: req.user.id,
            role: "store_manager",
          });

          const isPremium =
            manager?.subscriptionPlan === "premium" &&
            ["active", "trialing"].includes(manager?.subscriptionStatus);

          res.status(200).json({
            success: true,
            stores,
            subscription: {
              plan: isPremium ? "premium" : "free",
              storeLimit: isPremium ? null : 3,
              storeCount: stores.length,
            },
          });
        } catch (error) {
          console.error("Get manager stores error:", error);

          res.status(500).json({
            success: false,
            message: "Failed to fetch stores.",
          });
        }
      },
    );

    // CREATE NEW STORE
    app.post(
      "/manager/stores",
      verifyToken,
      verifyRole("store_manager"),
      async (req, res) => {
        try {
          const { storeName, description, address, phone, email } = req.body;

          if (!storeName?.trim() || !address?.trim() || !phone?.trim()) {
            return res.status(400).json({
              success: false,
              message: "Store name, address and phone are required.",
            });
          }

const manager = await usersCollection.findOne({
  $or: [
    { id: req.user.id },
    { _id: req.user.id },
    ...(ObjectId.isValid(req.user.id)
      ? [{ _id: new ObjectId(req.user.id) }]
      : []),
  ],
  role: "store_manager",
});

if (!manager) {
  return res.status(404).json({
    success: false,
    message: "Manager not found.",
  });
}

          if (!manager) {
            return res.status(404).json({
              success: false,
              message: "Manager not found.",
            });
          }

          const storeCount = await storesCollection.countDocuments({
            managerId: req.user.id,
          });

          const isPremium =
            manager.subscriptionPlan === "premium" &&
            ["active", "trialing"].includes(manager.subscriptionStatus);

          // FREE PLAN LIMIT
          if (!isPremium && storeCount >= 3) {
            return res.status(403).json({
              success: false,
              code: "PREMIUM_REQUIRED",
              message: "Free plan allows only 3 stores. Upgrade to Premium.",
            });
          }

          const newStore = {
            storeName: storeName.trim(),
            description: description?.trim() || "",
            address: address.trim(),
            phone: phone.trim(),
            email: email?.trim() || "",
            managerId: req.user.id,
            isActive: true,
            createdAt: new Date(),
            updatedAt: new Date(),
          };

          const result = await storesCollection.insertOne(newStore);

          res.status(201).json({
            success: true,
            message: "Store created successfully.",
            store: {
              ...newStore,
              _id: result.insertedId,
            },
          });
        } catch (error) {
          console.error("Create store error:", error);

          res.status(500).json({
            success: false,
            message: "Failed to create store.",
          });
        }
      },
    );

    // UPDATE STORE
    app.patch(
      "/manager/stores/:id",
      verifyToken,
      verifyRole("store_manager"),
      async (req, res) => {
        try {
          const { id } = req.params;

          if (!isValidObjectId(id)) {
            return res.status(400).json({
              success: false,
              message: "Invalid store ID.",
            });
          }

          const { storeName, description, address, phone, email } = req.body;

          const updateData = {
            updatedAt: new Date(),
          };

          if (storeName !== undefined) {
            if (!storeName.trim()) {
              return res.status(400).json({
                success: false,
                message: "Store name cannot be empty.",
              });
            }

            updateData.storeName = storeName.trim();
          }

          if (description !== undefined) {
            updateData.description = description.trim();
          }

          if (address !== undefined) {
            updateData.address = address.trim();
          }

          if (phone !== undefined) {
            updateData.phone = phone.trim();
          }

          if (email !== undefined) {
            updateData.email = email.trim();
          }

          const result = await storesCollection.updateOne(
            {
              _id: new ObjectId(id),
              managerId: req.user.id,
            },
            {
              $set: updateData,
            },
          );

          if (!result.matchedCount) {
            return res.status(404).json({
              success: false,
              message: "Store not found.",
            });
          }

          const updatedStore = await storesCollection.findOne({
            _id: new ObjectId(id),
            managerId: req.user.id,
          });

          res.status(200).json({
            success: true,
            message: "Store updated successfully.",
            store: updatedStore,
          });
        } catch (error) {
          console.error("Update store error:", error);

          res.status(500).json({
            success: false,
            message: "Failed to update store.",
          });
        }
      },
    );

    // DELETE STORE
    app.delete(
      "/manager/stores/:id",
      verifyToken,
      verifyRole("store_manager"),
      async (req, res) => {
        try {
          const { id } = req.params;

          if (!isValidObjectId(id)) {
            return res.status(400).json({
              success: false,
              message: "Invalid store ID.",
            });
          }

          const store = await storesCollection.findOne({
            _id: new ObjectId(id),
            managerId: req.user.id,
          });

          if (!store) {
            return res.status(404).json({
              success: false,
              message: "Store not found.",
            });
          }

          // Prevent deleting a store that still has products.
          const productCount = await productsCollection.countDocuments({
            storeId: {
              $in: [new ObjectId(id), id],
            },
            managerId: req.user.id,
          });

          if (productCount > 0) {
            return res.status(400).json({
              success: false,
              message:
                "Please remove or reassign this store's products before deleting it.",
            });
          }

          await storesCollection.deleteOne({
            _id: new ObjectId(id),
            managerId: req.user.id,
          });

          res.status(200).json({
            success: true,
            message: "Store deleted successfully.",
          });
        } catch (error) {
          console.error("Delete store error:", error);

          res.status(500).json({
            success: false,
            message: "Failed to delete store.",
          });
        }
      },
    );

    // ==================================================
    // 10. PROFILE IMAGE ROUTES
    // ==================================================

    // UPLOAD PROFILE IMAGE FROM COMPUTER

    app.post(
      "/profile/upload-image",
      verifyToken,
      upload.single("image"),
      async (req, res) => {
        try {
          if (!req.file) {
            return res.status(400).json({
              success: false,
              message: "Please select an image.",
            });
          }

          const base64Image = req.file.buffer.toString("base64");
          const imageUrl = await uploadToImgBB(base64Image);

          await saveProfileImage(req.user.id, imageUrl);

          res.status(200).json({
            success: true,
            message: "Profile picture updated successfully.",
            image: imageUrl,
          });
        } catch (error) {
          console.error("PROFILE IMAGE UPLOAD ERROR:", error);

          res.status(500).json({
            success: false,
            message: error.message || "Failed to upload profile image.",
          });
        }
      },
    );

    // IMPORT PROFILE IMAGE FROM URL

    app.post("/profile/upload-image-url", verifyToken, async (req, res) => {
      try {
        const { imageUrl } = req.body;

        if (typeof imageUrl !== "string" || !isValidHttpUrl(imageUrl.trim())) {
          return res.status(400).json({
            success: false,
            message: "Please provide a valid HTTP or HTTPS image URL.",
          });
        }

        const uploadedImageUrl = await uploadToImgBB(imageUrl.trim());

        await saveProfileImage(req.user.id, uploadedImageUrl);

        res.status(200).json({
          success: true,
          message: "Profile picture imported successfully.",
          image: uploadedImageUrl,
        });
      } catch (error) {
        console.error("PROFILE IMAGE URL ERROR:", error);

        res.status(500).json({
          success: false,
          message: error.message || "Failed to import image.",
        });
      }
    });

    // ==================================================
    // 11. PUBLIC PRODUCT ROUTES
    // ==================================================

    // GET APPROVED PRODUCTS ONLY

    app.get("/products", async (req, res) => {
      try {
        const products = await productsCollection
          .find({
            approvalStatus: "approved",
          })
          .sort({ _id: -1 })
          .toArray();

        res.status(200).json(products);
      } catch (error) {
        console.error("GET PRODUCTS ERROR:", error);

        res.status(500).json({
          success: false,
          message: "Failed to fetch products.",
        });
      }
    });

    // GET SINGLE APPROVED PRODUCT ONLY

    app.get("/products/:id", async (req, res) => {
      try {
        const { id } = req.params;

        if (!isValidObjectId(id)) {
          return res.status(400).json({
            success: false,
            message: "Invalid product ID.",
          });
        }

        const product = await productsCollection.findOne({
          _id: new ObjectId(id),
          approvalStatus: "approved",
        });

        if (!product) {
          return res.status(404).json({
            success: false,
            message: "Product not found.",
          });
        }

        res.status(200).json(product);
      } catch (error) {
        console.error("GET SINGLE PRODUCT ERROR:", error);

        res.status(500).json({
          success: false,
          message: "Failed to fetch product.",
        });
      }
    });

    // ==================================================
    // 12. REVIEW ROUTES
    // ==================================================

    // GET PRODUCT REVIEWS

    app.get("/products/:id/reviews", async (req, res) => {
      try {
        const { id } = req.params;

        if (!isValidObjectId(id)) {
          return res.status(400).json({
            success: false,
            message: "Invalid product ID.",
          });
        }

        const reviews = await reviewsCollection
          .find({ productId: id })
          .sort({ createdAt: -1 })
          .toArray();

        res.status(200).json({
          success: true,
          reviews,
        });
      } catch (error) {
        console.error("GET REVIEWS ERROR:", error);

        res.status(500).json({
          success: false,
          message: "Failed to fetch reviews.",
        });
      }
    });

    // ADD PRODUCT REVIEW

    app.post(
      "/products/:id/reviews",
      verifyToken,
      verifyRole("customer"),
      async (req, res) => {
        try {
          const { id } = req.params;
          const { rating, comment } = req.body;

          if (!isValidObjectId(id)) {
            return res.status(400).json({
              success: false,
              message: "Invalid product ID.",
            });
          }

          const numericRating = Number(rating);

          if (
            !Number.isInteger(numericRating) ||
            numericRating < 1 ||
            numericRating > 5
          ) {
            return res.status(400).json({
              success: false,
              message: "Rating must be between 1 and 5.",
            });
          }

          if (typeof comment !== "string" || !comment.trim()) {
            return res.status(400).json({
              success: false,
              message: "Review comment is required.",
            });
          }

          const product = await productsCollection.findOne({
            _id: new ObjectId(id),
            approvalStatus: "approved",
          });

          if (!product) {
            return res.status(404).json({
              success: false,
              message: "Product not found.",
            });
          }

          const deliveredOrders = await ordersCollection
            .find({
              customerId: req.user.id,
              status: "delivered",
            })
            .toArray();

          const hasPurchased = deliveredOrders.some((order) =>
            (order.items || []).some((item) => {
              const itemId =
                item.productId || item.product?._id || item._id || item.id;

              return String(itemId) === id;
            }),
          );

          if (!hasPurchased) {
            return res.status(403).json({
              success: false,
              message: "You can review only products from delivered orders.",
            });
          }

          const review = {
            productId: id,
            customerId: req.user.id,
            customerName: req.user.name || "Customer",
            rating: numericRating,
            comment: comment.trim(),
            createdAt: new Date(),
            updatedAt: new Date(),
          };

          const result = await reviewsCollection.insertOne(review);

          await updateProductRating(id);

          res.status(201).json({
            success: true,
            message: "Review submitted successfully.",
            review: {
              ...review,
              _id: result.insertedId,
            },
          });
        } catch (error) {
          if (error.code === 11000) {
            return res.status(409).json({
              success: false,
              message: "You have already reviewed this product.",
            });
          }

          console.error("ADD REVIEW ERROR:", error);

          res.status(500).json({
            success: false,
            message: "Failed to submit review.",
          });
        }
      },
    );

    // UPDATE OWN REVIEW

    app.patch(
      "/reviews/:id",
      verifyToken,
      verifyRole("customer"),
      async (req, res) => {
        try {
          const { id } = req.params;
          const { rating, comment } = req.body;

          if (!isValidObjectId(id)) {
            return res.status(400).json({
              success: false,
              message: "Invalid review ID.",
            });
          }

          const numericRating = Number(rating);

          if (
            !Number.isInteger(numericRating) ||
            numericRating < 1 ||
            numericRating > 5 ||
            typeof comment !== "string" ||
            !comment.trim()
          ) {
            return res.status(400).json({
              success: false,
              message: "Please provide a valid rating and comment.",
            });
          }

          const existingReview = await reviewsCollection.findOne({
            _id: new ObjectId(id),
            customerId: req.user.id,
          });

          if (!existingReview) {
            return res.status(404).json({
              success: false,
              message: "Review not found.",
            });
          }

          await reviewsCollection.updateOne(
            {
              _id: new ObjectId(id),
              customerId: req.user.id,
            },
            {
              $set: {
                rating: numericRating,
                comment: comment.trim(),
                updatedAt: new Date(),
              },
            },
          );

          const updatedReview = await reviewsCollection.findOne({
            _id: new ObjectId(id),
          });

          await updateProductRating(existingReview.productId);

          res.status(200).json({
            success: true,
            message: "Review updated successfully.",
            review: updatedReview,
          });
        } catch (error) {
          console.error("UPDATE REVIEW ERROR:", error);

          res.status(500).json({
            success: false,
            message: "Failed to update review.",
          });
        }
      },
    );

    // DELETE OWN REVIEW

    app.delete(
      "/reviews/:id",
      verifyToken,
      verifyRole("customer"),
      async (req, res) => {
        try {
          const { id } = req.params;

          if (!isValidObjectId(id)) {
            return res.status(400).json({
              success: false,
              message: "Invalid review ID.",
            });
          }

          const review = await reviewsCollection.findOne({
            _id: new ObjectId(id),
            customerId: req.user.id,
          });

          if (!review) {
            return res.status(404).json({
              success: false,
              message: "Review not found.",
            });
          }

          await reviewsCollection.deleteOne({
            _id: new ObjectId(id),
            customerId: req.user.id,
          });

          await updateProductRating(review.productId);

          res.status(200).json({
            success: true,
            message: "Review deleted successfully.",
          });
        } catch (error) {
          console.error("DELETE REVIEW ERROR:", error);

          res.status(500).json({
            success: false,
            message: "Failed to delete review.",
          });
        }
      },
    );

    // ==================================================
    // 13. ADMIN PRODUCT APPROVAL ROUTES
    // ==================================================

    // GET ALL PRODUCTS FOR ADMIN

    app.get(
      "/admin/products",
      verifyToken,
      verifyRole("admin"),
      async (req, res) => {
        try {
          const { status, search } = req.query;

          const query = {};

          if (status && ["pending", "approved", "rejected"].includes(status)) {
            query.approvalStatus = status;
          }

          if (search?.trim()) {
            query.name = {
              $regex: search.trim(),
              $options: "i",
            };
          }

          const products = await productsCollection
            .aggregate([
              { $match: query },
              {
                $lookup: {
                  from: "stores",
                  localField: "storeId",
                  foreignField: "_id",
                  as: "store",
                },
              },
              {
                $unwind: {
                  path: "$store",
                  preserveNullAndEmptyArrays: true,
                },
              },
              { $sort: { createdAt: -1 } },
            ])
            .toArray();

          res.status(200).json({
            success: true,
            products,
          });
        } catch (error) {
          console.error("ADMIN GET PRODUCTS ERROR:", error);

          res.status(500).json({
            success: false,
            message: "Failed to fetch products.",
          });
        }
      },
    );

    // APPROVE, REJECT OR UNAPPROVE PRODUCT

    app.patch(
      "/admin/products/:id/approval",
      verifyToken,
      verifyRole("admin"),
      async (req, res) => {
        try {
          const { id } = req.params;
          const { approvalStatus, adminNote } = req.body;

          // Validate product ID
          if (!isValidObjectId(id)) {
            return res.status(400).json({
              success: false,
              message: "Invalid product ID.",
            });
          }

          // Validate approval status
          if (!["approved", "rejected", "pending"].includes(approvalStatus)) {
            return res.status(400).json({
              success: false,
              message: "Status must be approved, rejected or pending.",
            });
          }

          // Rejection reason is mandatory
          if (
            approvalStatus === "rejected" &&
            (typeof adminNote !== "string" || !adminNote.trim())
          ) {
            return res.status(400).json({
              success: false,
              message: "Please provide a rejection reason.",
            });
          }

          // Check product existence
          const existingProduct = await productsCollection.findOne({
            _id: new ObjectId(id),
          });

          if (!existingProduct) {
            return res.status(404).json({
              success: false,
              message: "Product not found.",
            });
          }

          // Prepare update data
          const updateData = {
            approvalStatus,

            adminNote: approvalStatus === "rejected" ? adminNote.trim() : "",

            approvedAt: approvalStatus === "approved" ? new Date() : null,

            approvedBy: approvalStatus === "approved" ? req.user.id : null,

            updatedAt: new Date(),
          };

          // Update product
          await productsCollection.updateOne(
            { _id: new ObjectId(id) },
            {
              $set: updateData,
            },
          );

          // Get updated product
          const updatedProduct = await productsCollection.findOne({
            _id: new ObjectId(id),
          });

          return res.status(200).json({
            success: true,
            message:
              approvalStatus === "approved"
                ? "Product approved successfully."
                : approvalStatus === "rejected"
                  ? "Product rejected successfully."
                  : "Product moved to pending successfully.",
            product: updatedProduct,
          });
        } catch (error) {
          console.error("PRODUCT APPROVAL ERROR:", error);

          return res.status(500).json({
            success: false,
            message: "Failed to update product approval.",
          });
        }
      },
    );

    // ==================================================
    // 14. ADMIN USER MANAGEMENT ROUTES
    // ==================================================

    // GET ALL USERS

    app.get(
      "/admin/users",
      verifyToken,
      verifyRole("admin"),
      async (req, res) => {
        try {
          const users = await usersCollection
            .find(
              {},
              {
                projection: {
                  id: 1,
                  name: 1,
                  email: 1,
                  image: 1,
                  role: 1,
                  phone: 1,
                  createdAt: 1,
                  isActive: 1,
                },
              },
            )
            .sort({ createdAt: -1 })
            .toArray();

          const formattedUsers = users.map((user) => ({
            id: user.id || user._id.toString(),
            _id: user._id,
            name: user.name || "Unknown User",
            email: user.email || "",
            image: user.image || "",
            role: user.role || "customer",
            phone: user.phone || "",
            createdAt: user.createdAt || null,
            isActive: user.isActive !== false,
          }));

          res.status(200).json({
            success: true,
            users: formattedUsers,
          });
        } catch (error) {
          console.error("ADMIN GET USERS ERROR:", error);

          res.status(500).json({
            success: false,
            message: "Failed to fetch users.",
          });
        }
      },
    );

    // ACTIVATE / DEACTIVATE STORE MANAGER

    app.patch(
      "/admin/users/:id/status",
      verifyToken,
      verifyRole("admin"),
      async (req, res) => {
        try {
          const { id } = req.params;
          const { isActive } = req.body;

          if (typeof isActive !== "boolean") {
            return res.status(400).json({
              success: false,
              message: "isActive must be a boolean value.",
            });
          }

          // Find user by Better Auth ID or MongoDB ObjectId.
          const conditions = [{ id }, { _id: id }];

          if (isValidObjectId(id)) {
            conditions.push({ _id: new ObjectId(id) });
          }

          const existingUser = await usersCollection.findOne({
            $or: conditions,
          });

          if (!existingUser) {
            return res.status(404).json({
              success: false,
              message: "User not found.",
            });
          }

          // Only store managers can be activated/deactivated.
          if (existingUser.role !== "store_manager") {
            return res.status(403).json({
              success: false,
              message: "Only store managers can be updated.",
            });
          }

          const userSelector = existingUser._id
            ? { _id: existingUser._id }
            : { id: existingUser.id };

          await usersCollection.updateOne(userSelector, {
            $set: {
              isActive,
              updatedAt: new Date(),
            },
          });

          res.status(200).json({
            success: true,
            message: isActive
              ? "Store manager activated successfully."
              : "Store manager deactivated successfully.",
            user: {
              id: existingUser.id || existingUser._id.toString(),
              isActive,
            },
          });
        } catch (error) {
          console.error("ADMIN UPDATE USER STATUS ERROR:", error);

          res.status(500).json({
            success: false,
            message: "Failed to update user status.",
          });
        }
      },
    );

    // ==========================================
    // ADMIN: DELETE PRODUCT
    // ==========================================
    app.delete(
      "/admin/products/:id",
      verifyToken,
      verifyRole("admin"),
      async (req, res) => {
        try {
          const { id } = req.params;

          if (!ObjectId.isValid(id)) {
            return res.status(400).send({
              success: false,
              message: "Invalid product ID.",
            });
          }

          const result = await productsCollection.deleteOne({
            _id: new ObjectId(id),
          });

          if (!result.deletedCount) {
            return res.status(404).send({
              success: false,
              message: "Product not found.",
            });
          }

          res.send({
            success: true,
            message: "Product deleted successfully.",
          });
        } catch (error) {
          console.error("Admin delete product error:", error);

          res.status(500).send({
            success: false,
            message: "Failed to delete product.",
          });
        }
      },
    );

    // DELETE USER (ADMIN ONLY)
    app.delete(
      "/admin/users/:id",
      verifyToken,
      verifyRole("admin"),
      async (req, res) => {
        try {
          const { id } = req.params;

          if (!id) {
            return res.status(400).send({
              success: false,
              message: "User ID is required.",
            });
          }

          const user = await usersCollection.findOne({
            $or: [
              { id },
              ...(ObjectId.isValid(id) ? [{ _id: new ObjectId(id) }] : []),
            ],
          });

          if (!user) {
            return res.status(404).send({
              success: false,
              message: "User not found.",
            });
          }

          // Never allow deleting admin accounts
          if (user.role === "admin") {
            return res.status(403).send({
              success: false,
              message: "Admin accounts cannot be deleted.",
            });
          }

          const result = await usersCollection.deleteOne({
            _id: user._id,
          });

          if (!result.deletedCount) {
            return res.status(400).send({
              success: false,
              message: "Failed to delete user.",
            });
          }

          res.send({
            success: true,
            message: "User deleted successfully.",
          });
        } catch (error) {
          console.error("Delete user error:", error);

          res.status(500).send({
            success: false,
            message: "Failed to delete user.",
          });
        }
      },
    );

    // ==========================================
    // ADMIN: GET ALL STORES
    // ==========================================
    app.get(
      "/admin/stores",
      verifyToken,
      verifyRole("admin"),
      async (req, res) => {
        try {
          const stores = await storesCollection
            .find({})
            .sort({ _id: -1 })
            .toArray();

          const users = await usersCollection.find({}).toArray();
          const products = await productsCollection.find({}).toArray();

          const formattedStores = stores.map((store) => {
            const manager = users.find(
              (user) => String(user.id || user._id) === String(store.managerId),
            );

            const storeName = store.storeName || store.name || "Unnamed Store";

            // Existing products are associated with a store by storeName.
            const productCount = products.filter(
              (product) => product.storeName === storeName,
            ).length;

            return {
              id: store._id.toString(),
              storeName,
              description: store.description || "",
              address: store.address || "",
              phone: store.phone || "",
              email: store.email || "",
              managerId: store.managerId || "",
              managerName: manager?.name || "Not assigned",
              managerEmail: manager?.email || "",
              managerImage: manager?.image || "",
              productCount,
              isActive: store.isActive !== false,
              updatedAt: store.updatedAt || store.createdAt || null,
            };
          });

          res.send({
            success: true,
            stores: formattedStores,
          });
        } catch (error) {
          console.error("Admin get stores error:", error);
          res.status(500).send({
            success: false,
            message: "Failed to fetch stores.",
          });
        }
      },
    );

    // ==========================================
    // ADMIN: UPDATE STORE STATUS
    // ==========================================
    app.patch(
      "/admin/stores/:id/status",
      verifyToken,
      verifyRole("admin"),
      async (req, res) => {
        try {
          const { id } = req.params;
          const { isActive } = req.body;

          if (!ObjectId.isValid(id)) {
            return res.status(400).send({
              success: false,
              message: "Invalid store ID.",
            });
          }

          if (typeof isActive !== "boolean") {
            return res.status(400).send({
              success: false,
              message: "isActive must be true or false.",
            });
          }

          const result = await storesCollection.updateOne(
            { _id: new ObjectId(id) },
            {
              $set: {
                isActive,
                updatedAt: new Date(),
              },
            },
          );

          if (!result.matchedCount) {
            return res.status(404).send({
              success: false,
              message: "Store not found.",
            });
          }

          res.send({
            success: true,
            message: `Store ${isActive ? "activated" : "deactivated"} successfully.`,
          });
        } catch (error) {
          console.error("Admin update store status error:", error);
          res.status(500).send({
            success: false,
            message: "Failed to update store status.",
          });
        }
      },
    );

    // ==========================================
    // ADMIN: DELETE STORE
    // ==========================================
    app.delete(
      "/admin/stores/:id",
      verifyToken,
      verifyRole("admin"),
      async (req, res) => {
        try {
          const { id } = req.params;

          if (!ObjectId.isValid(id)) {
            return res.status(400).send({
              success: false,
              message: "Invalid store ID.",
            });
          }

          const result = await storesCollection.deleteOne({
            _id: new ObjectId(id),
          });

          if (!result.deletedCount) {
            return res.status(404).send({
              success: false,
              message: "Store not found.",
            });
          }

          res.send({
            success: true,
            message: "Store deleted successfully.",
          });
        } catch (error) {
          console.error("Admin delete store error:", error);
          res.status(500).send({
            success: false,
            message: "Failed to delete store.",
          });
        }
      },
    );

    // ==================================================
    // 14. ADMIN DASHBOARD
    // ==================================================

    app.get(
      "/admin/dashboard",
      verifyToken,
      verifyRole("admin"),
      async (req, res) => {
        try {
          const [
            totalCustomers,
            totalManagers,
            totalStores,
            totalProducts,
            pendingProducts,
            approvedProducts,
            rejectedProducts,
            totalOrders,
            pendingOrders,
            deliveredOrders,
            revenueResult,
          ] = await Promise.all([
            usersCollection.countDocuments({ role: "customer" }),
            usersCollection.countDocuments({ role: "store_manager" }),
            storesCollection.countDocuments(),
            productsCollection.countDocuments(),

            productsCollection.countDocuments({
              approvalStatus: "pending",
            }),

            productsCollection.countDocuments({
              approvalStatus: "approved",
            }),

            productsCollection.countDocuments({
              approvalStatus: "rejected",
            }),

            ordersCollection.countDocuments(),
            ordersCollection.countDocuments({ status: "pending" }),
            ordersCollection.countDocuments({ status: "delivered" }),

            transactionsCollection
              .aggregate([
                { $match: { status: "success" } },
                {
                  $group: {
                    _id: null,
                    total: { $sum: "$amount" },
                  },
                },
              ])
              .toArray(),
          ]);

          res.status(200).json({
            success: true,
            statistics: {
              totalCustomers,
              totalManagers,
              totalStores,
              totalProducts,
              pendingProducts,
              approvedProducts,
              rejectedProducts,
              totalOrders,
              pendingOrders,
              deliveredOrders,
              totalRevenue: revenueResult[0]?.total || 0,
            },
          });
        } catch (error) {
          console.error("ADMIN DASHBOARD ERROR:", error);

          res.status(500).json({
            success: false,
            message: "Failed to load admin dashboard statistics.",
          });
        }
      },
    );

    // ==================================================
    // 15. STORE MANAGER DASHBOARD
    // ==================================================

    app.get(
      "/manager/dashboard",
      verifyToken,
      verifyRole("store_manager"),
      async (req, res) => {
        try {
          const store = await getAssignedStore(req.user.id);

          if (!store) {
            return res.status(404).json({
              success: false,
              message: "No store is assigned to your account.",
            });
          }

          const [
            totalProducts,
            availableProducts,
            unavailableProducts,
            pendingProducts,
            approvedProducts,
            rejectedProducts,
          ] = await Promise.all([
            productsCollection.countDocuments({
              managerId: req.user.id,
            }),

            productsCollection.countDocuments({
              managerId: req.user.id,
              availability: { $ne: false },
            }),

            productsCollection.countDocuments({
              managerId: req.user.id,
              availability: false,
            }),

            productsCollection.countDocuments({
              managerId: req.user.id,
              approvalStatus: "pending",
            }),

            productsCollection.countDocuments({
              managerId: req.user.id,
              approvalStatus: "approved",
            }),

            productsCollection.countDocuments({
              managerId: req.user.id,
              approvalStatus: "rejected",
            }),
          ]);

          res.status(200).json({
            success: true,
            message: "Welcome to Store Manager Dashboard.",
            user: req.user,
            store,
            statistics: {
              totalProducts,
              availableProducts,
              unavailableProducts,
              pendingProducts,
              approvedProducts,
              rejectedProducts,
            },
          });
        } catch (error) {
          console.error("MANAGER DASHBOARD ERROR:", error);

          res.status(500).json({
            success: false,
            message: "Failed to load manager dashboard.",
          });
        }
      },
    );

    // ==================================================
    // 16. CUSTOMER DASHBOARD
    // ==================================================

    app.get(
      "/customer/dashboard",
      verifyToken,
      verifyRole("customer"),
      async (req, res) => {
        try {
          const [totalOrders, pendingOrders, deliveredOrders] =
            await Promise.all([
              ordersCollection.countDocuments({
                customerId: req.user.id,
              }),

              ordersCollection.countDocuments({
                customerId: req.user.id,
                status: "pending",
              }),

              ordersCollection.countDocuments({
                customerId: req.user.id,
                status: "delivered",
              }),
            ]);

          res.status(200).json({
            success: true,
            message: "Welcome to Customer Dashboard.",
            user: req.user,
            statistics: {
              totalOrders,
              pendingOrders,
              deliveredOrders,
            },
          });
        } catch (error) {
          console.error("CUSTOMER DASHBOARD ERROR:", error);

          res.status(500).json({
            success: false,
            message: "Failed to load customer dashboard.",
          });
        }
      },
    );

    // ==================================================
    // 17. ERROR HANDLING
    // ==================================================

    app.use((err, req, res, next) => {
      console.error("SERVER ERROR:", err);

      if (err instanceof multer.MulterError) {
        if (err.code === "LIMIT_FILE_SIZE") {
          return res.status(400).json({
            success: false,
            message: "Image size must not exceed 5MB.",
          });
        }

        if (err.code === "LIMIT_UNEXPECTED_FILE") {
          return res.status(400).json({
            success: false,
            message: "Maximum 5 images are allowed.",
          });
        }

        return res.status(400).json({
          success: false,
          message: err.message,
        });
      }

      if (err.message?.includes("Only JPG, PNG and WEBP")) {
        return res.status(400).json({
          success: false,
          message: err.message,
        });
      }

      res.status(500).json({
        success: false,
        message: "Something went wrong on the server.",
      });
    });

    // ==================================================
    // 18. START SERVER
    // ==================================================

    app.listen(port, () => {
      console.log(`Nature Avenue server running on port ${port}`);
      console.log(`Local URL: http://localhost:${port}`);
    });
  } catch (error) {
    console.error("Database connection failed:", error);
    process.exit(1);
  }
}

// ==================================================
// 19. RUN APPLICATION
// ==================================================

run();
