-- RedefineTables
PRAGMA defer_foreign_keys=ON;
PRAGMA foreign_keys=OFF;
CREATE TABLE "new_EnrichLookup" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "ownerId" TEXT,
    "provider" TEXT NOT NULL DEFAULT 'hunter',
    "keySlot" INTEGER NOT NULL DEFAULT 1,
    "kind" TEXT NOT NULL,
    "queryKey" TEXT NOT NULL,
    "reservedUnits" REAL NOT NULL,
    "usedUnits" REAL,
    "status" TEXT NOT NULL,
    "result" TEXT,
    "error" TEXT,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "settledAt" DATETIME
);
INSERT INTO "new_EnrichLookup" ("createdAt", "error", "id", "kind", "ownerId", "provider", "queryKey", "reservedUnits", "result", "settledAt", "status", "usedUnits") SELECT "createdAt", "error", "id", "kind", "ownerId", "provider", "queryKey", "reservedUnits", "result", "settledAt", "status", "usedUnits" FROM "EnrichLookup";
DROP TABLE "EnrichLookup";
ALTER TABLE "new_EnrichLookup" RENAME TO "EnrichLookup";
CREATE INDEX "EnrichLookup_ownerId_queryKey_idx" ON "EnrichLookup"("ownerId", "queryKey");
CREATE INDEX "EnrichLookup_ownerId_createdAt_idx" ON "EnrichLookup"("ownerId", "createdAt");
PRAGMA foreign_keys=ON;
PRAGMA defer_foreign_keys=OFF;

