require("dotenv").config();

const multer = require("multer");
const { verifyToken, verifyRole } = require("./middleware/verifyToken");
const express = require("express");
const cors = require("cors");

const { MongoClient, ServerApiVersion, ObjectId } = require("mongodb");

const app = express();
const port = process.env.PORT || 5000;

app.use(cors());
app.use(express.json());

const upload = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: 5 * 1024 * 1024,
  },
  fileFilter: (req, file, cb) => {
    const allowedTypes = ["image/jpeg", "image/png", "image/webp"];

    if (!allowedTypes.includes(file.mimetype)) {
      return cb(new Error("Only JPG, PNG and WEBP images are allowed."));
    }

    cb(null, true);
  },
});

const client = new MongoClient(process.env.MONGODB_URL, {
  serverApi: {
    version: ServerApiVersion.v1,
    strict: true,
    deprecationErrors: true,
  },
});

async function run() {
  try {
    await client.connect();

    const db = client.db("NatureAvenue");

    const productsCollection = db.collection("products");
    const usersCollection = db.collection("user");
    const storesCollection = db.collection("stores");
    const ordersCollection = db.collection("orders");
    const transactionsCollection = db.collection("transactions");

    // Upload profile image to ImgBB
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

    // Save profile image URL to MongoDB

    async function saveProfileImage(userId, imageUrl) {
      const conditions = [{ id: userId }];

      // Better Auth MongoDB ObjectId support
      if (ObjectId.isValid(userId)) {
        conditions.push({
          _id: new ObjectId(userId),
        });
      }

      // String _id support
      conditions.push({
        _id: userId,
      });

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
        console.error("USER NOT FOUND:", userId);

        throw new Error("User not found in Better Auth database.");
      }

      return imageUrl;
    }

    // Get logged-in customer's orders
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

    // Cancel a pending order
    app.patch(
      "/customer/orders/:id/cancel",
      verifyToken,
      verifyRole("customer"),
      async (req, res) => {
        try {
          const { id } = req.params;

          if (!ObjectId.isValid(id)) {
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

    // Add Product - Store Manager (Maximum 5 Images)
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
            stock,
            shortDescription,
            description,
          } = req.body;

          if (
            !name?.trim() ||
            !category ||
            !price ||
            !unit ||
            stock === undefined ||
            !shortDescription?.trim()
          ) {
            return res.status(400).json({
              success: false,
              message: "Please fill in all required fields.",
            });
          }

          const regularPrice = Number(price);
          const discountPercentage = Number(discount || 0);
          const stockQuantity = Number(stock);

          if (
            !Number.isFinite(regularPrice) ||
            regularPrice <= 0 ||
            !Number.isFinite(discountPercentage) ||
            discountPercentage < 0 ||
            discountPercentage > 100 ||
            !Number.isInteger(stockQuantity) ||
            stockQuantity < 0
          ) {
            return res.status(400).json({
              success: false,
              message: "Please provide valid price, discount and stock.",
            });
          }
          console.log("LOGGED IN MANAGER ID:", req.user.id);
          console.log("LOGGED IN MANAGER ROLE:", req.user.role);

          const allStores = await storesCollection.find({}).toArray();

          console.log("ALL STORES:", allStores);
          // Find assigned store
          const assignedStore = await storesCollection.findOne({
            managerId: req.user.id,
          });

          console.log("ASSIGNED STORE:", assignedStore);

          if (!assignedStore) {
            return res.status(403).json({
              success: false,
              message: "No store is assigned to your account.",
            });
          }

          // Get uploaded files and image URLs
          const imageUrls = req.body.imageUrls
            ? Array.isArray(req.body.imageUrls)
              ? req.body.imageUrls
              : [req.body.imageUrls]
            : [];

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

          // Upload computer images to ImgBB
          const uploadedImageUrls = await Promise.all(
            uploadedFiles.map((file) =>
              uploadToImgBB(file.buffer.toString("base64")),
            ),
          );

          // Import URL images to ImgBB
          for (const imageLink of imageUrls) {
            let parsedUrl;

            try {
              parsedUrl = new URL(imageLink.trim());
            } catch {
              return res.status(400).json({
                success: false,
                message: "Invalid image URL.",
              });
            }

            if (!["http:", "https:"].includes(parsedUrl.protocol)) {
              return res.status(400).json({
                success: false,
                message: "Only HTTP and HTTPS image URLs are allowed.",
              });
            }

            const importedImage = await uploadToImgBB(imageLink.trim());
            uploadedImageUrls.push(importedImage);
          }

          const discountPrice =
            discountPercentage > 0
              ? Number(
                  (
                    regularPrice -
                    (regularPrice * discountPercentage) / 100
                  ).toFixed(2),
                )
              : null;

          const newProduct = {
            name: name.trim(),
            image: uploadedImageUrls[0],
            images: uploadedImageUrls,
            rating: 0,
            category,
            discount: discountPercentage,
            storeName: assignedStore.storeName || assignedStore.name,
            storeId: assignedStore._id,
            managerId: req.user.id,
            price: regularPrice,
            discountPrice,
            unit,
            stock: stockQuantity,
            shortDescription: shortDescription.trim(),
            description: description?.trim() || "",
            createdAt: new Date(),
            updatedAt: new Date(),
          };

          const result = await productsCollection.insertOne(newProduct);

          res.status(201).json({
            success: true,
            message: "Product added successfully.",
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

    // GET: Manager-এর নিজের Store-এর Products
app.get(
  "/manager/products",
  verifyToken,
  verifyRole("store_manager"),
  async (req, res) => {
    try {
      const products = await productsCollection
        .find({ managerId: req.user.id })
        .sort({ createdAt: -1 })
        .toArray();

      res.json({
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
  }
);

// DELETE: Manager নিজের Product-ই delete করতে পারবে
app.delete(
  "/manager/products/:id",
  verifyToken,
  verifyRole("store_manager"),
  async (req, res) => {
    try {
      const { id } = req.params;

      if (!ObjectId.isValid(id)) {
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
          message: "Product not found or you are not authorized to delete it.",
        });
      }

      res.json({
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
  }
);

// GET Manager Products
app.get(
  "/manager/products",
  verifyToken,
  verifyRole("store_manager"),
  async (req, res) => {
    try {
      const products = await productsCollection
        .find({ managerId: req.user.id })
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

// DELETE Manager Product
app.delete(
  "/manager/products/:id",
  verifyToken,
  verifyRole("store_manager"),
  async (req, res) => {
    try {
      const { id } = req.params;

      if (!ObjectId.isValid(id)) {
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
          message: "Product not found or you do not have permission to delete it.",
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

// GET Single Manager Product
app.get(
  "/manager/products/:id",
  verifyToken,
  verifyRole("store_manager"),
  async (req, res) => {
    try {
      const { id } = req.params;

      if (!ObjectId.isValid(id)) {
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

      res.status(200).json({ success: true, product });
    } catch (error) {
      console.error("GET MANAGER PRODUCT ERROR:", error);
      res.status(500).json({
        success: false,
        message: "Failed to fetch product.",
      });
    }
  },
);

// UPDATE Manager Product
app.patch(
  "/manager/products/:id",
  verifyToken,
  verifyRole("store_manager"),
  upload.array("images", 5),
  async (req, res) => {
    try {
      const { id } = req.params;

      if (!ObjectId.isValid(id)) {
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
        stock,
        shortDescription,
        description,
      } = req.body;

      if (
        !name?.trim() ||
        !category ||
        !price ||
        !unit ||
        stock === undefined ||
        !shortDescription?.trim()
      ) {
        return res.status(400).json({
          success: false,
          message: "Please fill in all required fields.",
        });
      }

      const regularPrice = Number(price);
      const discountPercentage = Number(discount || 0);
      const stockQuantity = Number(stock);

      if (
        !Number.isFinite(regularPrice) ||
        regularPrice <= 0 ||
        !Number.isFinite(discountPercentage) ||
        discountPercentage < 0 ||
        discountPercentage > 100 ||
        !Number.isInteger(stockQuantity) ||
        stockQuantity < 0
      ) {
        return res.status(400).json({
          success: false,
          message: "Please provide valid price, discount and stock.",
        });
      }

      let retainedImages = req.body.existingImages || [];

      if (!Array.isArray(retainedImages)) {
        retainedImages = [retainedImages];
      }

      const uploadedFiles = req.files || [];
      const imageUrls = req.body.imageUrls
        ? Array.isArray(req.body.imageUrls)
          ? req.body.imageUrls
          : [req.body.imageUrls]
        : [];

      if (retainedImages.length + uploadedFiles.length + imageUrls.length > 5) {
        return res.status(400).json({
          success: false,
          message: "Maximum 5 images are allowed.",
        });
      }

      const uploadedImageUrls = [];

      for (const file of uploadedFiles) {
        const imageUrl = await uploadToImgBB(
          file.buffer.toString("base64"),
        );
        uploadedImageUrls.push(imageUrl);
      }

      for (const imageLink of imageUrls) {
        let parsedUrl;

        try {
          parsedUrl = new URL(imageLink.trim());
        } catch {
          return res.status(400).json({
            success: false,
            message: "Invalid image URL.",
          });
        }

        if (!["http:", "https:"].includes(parsedUrl.protocol)) {
          return res.status(400).json({
            success: false,
            message: "Only HTTP or HTTPS image URLs are allowed.",
          });
        }

        const importedImage = await uploadToImgBB(imageLink.trim());
        uploadedImageUrls.push(importedImage);
      }

      const finalImages = [
        ...retainedImages,
        ...uploadedImageUrls,
      ];

      if (finalImages.length === 0) {
        return res.status(400).json({
          success: false,
          message: "At least one product image is required.",
        });
      }

      const discountPrice =
        discountPercentage > 0
          ? Number(
              (
                regularPrice -
                (regularPrice * discountPercentage) / 100
              ).toFixed(2),
            )
          : null;

      const updatedProduct = {
        name: name.trim(),
        image: finalImages[0],
        images: finalImages,
        category,
        price: regularPrice,
        discount: discountPercentage,
        discountPrice,
        unit,
        stock: stockQuantity,
        shortDescription: shortDescription.trim(),
        description: description?.trim() || "",
        updatedAt: new Date(),
      };

      await productsCollection.updateOne(
        {
          _id: new ObjectId(id),
          managerId: req.user.id,
        },
        { $set: updatedProduct },
      );

      res.status(200).json({
        success: true,
        message: "Product updated successfully.",
        product: {
          ...existingProduct,
          ...updatedProduct,
        },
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

// GET Manager Assigned Store
app.get(
  "/manager/store",
  verifyToken,
  verifyRole("store_manager"),
  async (req, res) => {
    try {
      const store = await storesCollection.findOne({
        managerId: req.user.id,
      });

      if (!store) {
        return res.status(404).json({
          success: false,
          message: "No store is assigned to your account.",
        });
      }

      res.status(200).json({
        success: true,
        store,
      });
    } catch (error) {
      console.error("GET MANAGER STORE ERROR:", error);

      res.status(500).json({
        success: false,
        message: "Failed to fetch store information.",
      });
    }
  },
);

app.patch(
  "/manager/store",
  verifyToken,
  verifyRole("store_manager"),
  async (req, res) => {
    try {
      const { storeName, description, address, phone, email } = req.body;

      if (!storeName?.trim()) {
        return res.status(400).json({
          success: false,
          message: "Store name is required.",
        });
      }

      const result = await storesCollection.updateOne(
        { managerId: req.user.id },
        {
          $set: {
            storeName: storeName.trim(),
            description: description?.trim() || "",
            address: address?.trim() || "",
            phone: phone?.trim() || "",
            email: email?.trim() || "",
            updatedAt: new Date(),
          },
        },
      );

      if (result.matchedCount === 0) {
        return res.status(404).json({
          success: false,
          message: "No assigned store found.",
        });
      }

      const updatedStore = await storesCollection.findOne({
        managerId: req.user.id,
      });

      res.status(200).json({
        success: true,
        message: "Store updated successfully.",
        store: updatedStore,
      });
    } catch (error) {
      console.error("UPDATE MANAGER STORE ERROR:", error);

      res.status(500).json({
        success: false,
        message: "Failed to update store.",
      });
    }
  },
);
    // 1. Upload image from computer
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

    // 2. Import image from URL and upload to ImgBB
    app.post("/profile/upload-image-url", verifyToken, async (req, res) => {
      try {
        const { imageUrl } = req.body;

        if (!imageUrl || typeof imageUrl !== "string") {
          return res.status(400).json({
            success: false,
            message: "Please provide an image URL.",
          });
        }

        let parsedUrl;

        try {
          parsedUrl = new URL(imageUrl);
        } catch {
          return res.status(400).json({
            success: false,
            message: "Invalid image URL.",
          });
        }

        if (!["http:", "https:"].includes(parsedUrl.protocol)) {
          return res.status(400).json({
            success: false,
            message: "Only HTTP and HTTPS image URLs are allowed.",
          });
        }

        const uploadedImageUrl = await uploadToImgBB(imageUrl);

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

    console.log("MongoDB Connected Successfully!");

    // Root Route
    app.get("/", (req, res) => {
      res.send("Nature Avenue CRUD server is running!");
    });

    // Get All Products
    app.get("/products", async (req, res) => {
      try {
        const products = await productsCollection
          .find()
          .sort({ _id: -1 })
          .toArray();

        res.status(200).json(products);
      } catch (error) {
        console.error("GET PRODUCTS ERROR:", error);

        res.status(500).json({
          message: "Failed to fetch products",
        });
      }
    });

    // Get Single Product
    app.get("/products/:id", async (req, res) => {
      try {
        const { id } = req.params;

        if (!ObjectId.isValid(id)) {
          return res.status(400).json({
            message: "Invalid product ID",
          });
        }

        const product = await productsCollection.findOne({
          _id: new ObjectId(id),
        });

        if (!product) {
          return res.status(404).json({
            message: "Product not found",
          });
        }

        res.status(200).json(product);
      } catch (error) {
        console.error("GET SINGLE PRODUCT ERROR:", error);

        res.status(500).json({
          message: "Failed to fetch product",
        });
      }
    });

    // Admin Dashboard Statistics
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
            totalOrders,
            pendingOrders,
            deliveredOrders,
            revenueResult,
          ] = await Promise.all([
            usersCollection.countDocuments({ role: "customer" }),
            usersCollection.countDocuments({ role: "store_manager" }),
            storesCollection.countDocuments(),
            productsCollection.countDocuments(),
            ordersCollection.countDocuments(),
            ordersCollection.countDocuments({ status: "pending" }),
            ordersCollection.countDocuments({ status: "delivered" }),
            transactionsCollection
              .aggregate([
                {
                  $match: {
                    status: "success",
                  },
                },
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
            message: "Failed to load admin dashboard statistics",
          });
        }
      },
    );

    // Store Manager Dashboard Test
    app.get(
      "/manager/dashboard",
      verifyToken,
      verifyRole("store_manager"),
      (req, res) => {
        res.json({
          message: "Welcome to Store Manager Dashboard",
          user: req.user,
        });
      },
    );

    // Customer Dashboard Test
    app.get(
      "/customer/dashboard",
      verifyToken,
      verifyRole("customer"),
      (req, res) => {
        res.json({
          message: "Welcome to Customer Dashboard",
          user: req.user,
        });
      },
    );

    app.listen(port, () => {
      console.log(`Server running on port ${port}`);
    });
  } catch (error) {
    console.error("Database connection failed:", error);
  }
}

run();
