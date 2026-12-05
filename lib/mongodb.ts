
import { MongoClient, type Db } from "mongodb";

const uri = process.env.MONGODB_URI;
const dbName = process.env.MONGODB_DB || "gallery_of_arts";

if (!uri) {
  throw new Error("Please add MONGODB_URI to your .env.local file");
}

const globalForMongo = globalThis as typeof globalThis & {
  mongoClientPromise?: Promise<MongoClient>;
};

function getClientPromise(): Promise<MongoClient> {
  if (globalForMongo.mongoClientPromise) {
    return globalForMongo.mongoClientPromise;
  }

  const client = new MongoClient(uri);
  let clientPromise: Promise<MongoClient>;
  clientPromise = client.connect().catch(async (error: unknown) => {
    if (globalForMongo.mongoClientPromise === clientPromise) {
      delete globalForMongo.mongoClientPromise;
    }
    try {
      await client.close();
    } catch (closeError) {
      console.error("Could not close MongoDB client after a connection failure:", closeError);
    }
    throw error;
  });
  globalForMongo.mongoClientPromise = clientPromise;
  return clientPromise;
}

export async function getDb(): Promise<Db> {
  const client = await getClientPromise();
  return client.db(dbName);
}

export async function getMongoClient(): Promise<MongoClient> {
  return getClientPromise();
}
