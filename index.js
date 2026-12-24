
require("dotenv").config();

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

// MongoDB Connection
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

    // Collections
    const productsCollection = db.collection("products");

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
          error: error.message,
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
          error: error.message,
        });
      }
    });

    // Start Server
    app.listen(port, () => {
      console.log(`Server running on port ${port}`);
    });

  } catch (error) {
    console.error("Database connection failed:", error);
  }
}

run();
