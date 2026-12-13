import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { FileStore, MemoryStore } from "../../src/storage/store.js";
import { MemoryLeaseStore } from "../../src/storage/lease.js";
import { leaseConformance, storeConformance } from "../helpers/store-conformance.js";

storeConformance("MemoryStore", () => new MemoryStore());
storeConformance("FileStore", () => new FileStore(path.join(fs.mkdtempSync(path.join(os.tmpdir(), "zrun-store-")), "store.json")));
leaseConformance("MemoryLeaseStore", () => new MemoryLeaseStore());
