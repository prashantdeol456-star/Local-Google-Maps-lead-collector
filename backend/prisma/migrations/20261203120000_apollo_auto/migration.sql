-- CreateTable
CREATE TABLE "ApolloAutoFetch" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "ownerId" TEXT,
    "name" TEXT NOT NULL,
    "filters" TEXT NOT NULL,
    "dailyLimit" INTEGER NOT NULL DEFAULT 25,
    "enabled" BOOLEAN NOT NULL DEFAULT true,
    "saveToApollo" BOOLEAN NOT NULL DEFAULT false,
    "apolloSlot" INTEGER NOT NULL DEFAULT 1,
    "nextPage" INTEGER NOT NULL DEFAULT 1,
    "day" TEXT,
    "fetchedToday" INTEGER NOT NULL DEFAULT 0,
    "totalFetched" INTEGER NOT NULL DEFAULT 0,
    "doneDay" TEXT,
    "lastRunAt" DATETIME,
    "lastNote" TEXT,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL
);

-- CreateIndex
CREATE INDEX "ApolloAutoFetch_ownerId_idx" ON "ApolloAutoFetch"("ownerId");

