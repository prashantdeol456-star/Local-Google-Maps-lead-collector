-- CreateTable
CREATE TABLE "ApolloAutoFetch" (
    "id" TEXT NOT NULL,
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
    "lastRunAt" TIMESTAMP(3),
    "lastNote" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ApolloAutoFetch_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "ApolloAutoFetch_ownerId_idx" ON "ApolloAutoFetch"("ownerId");

