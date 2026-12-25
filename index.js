
require("dotenv").config();

const { verifyToken, verifyRole } = require("./middleware/verifyToken");
const express = require("express");
const cors = require("cors");

const {
  MongoClient,
  ServerApiVersion,
  ObjectId,
} = require("mongodb");

const app = express();
const port = process.env.PORT || 5000;

app.use(cors());
app.use(express.json());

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
        transactionsCollection.aggregate([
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
        ]).toArray(),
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
  }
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
      }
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
      }
    );

    app.listen(port, () => {
      console.log(`Server running on port ${port}`);
    });
  } catch (error) {
    console.error("Database connection failed:", error);
  }
}

run();
