-- CreateTable
CREATE TABLE "LinkedInPost" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "ownerId" TEXT,
    "url" TEXT NOT NULL,
    "source" TEXT NOT NULL,
    "feedId" TEXT,
    "author" TEXT,
    "title" TEXT NOT NULL DEFAULT '',
    "text" TEXT NOT NULL DEFAULT '',
    "commentsText" TEXT NOT NULL DEFAULT '',
    "hashtags" TEXT NOT NULL DEFAULT '[]',
    "phones" TEXT NOT NULL DEFAULT '[]',
    "emails" TEXT NOT NULL DEFAULT '[]',
    "matched" TEXT NOT NULL DEFAULT '[]',
    "publishedAt" DATETIME,
    "status" TEXT NOT NULL DEFAULT 'new',
    "note" TEXT,
    "aiComment" TEXT,
    "aiDm" TEXT,
    "aiAt" DATETIME,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL
);

-- CreateTable
CREATE TABLE "LinkedInPostFeed" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "ownerId" TEXT,
    "name" TEXT NOT NULL,
    "rssUrl" TEXT NOT NULL,
    "include" TEXT NOT NULL DEFAULT '[]',
    "exclude" TEXT NOT NULL DEFAULT '[]',
    "enabled" BOOLEAN NOT NULL DEFAULT true,
    "lastFetchAt" DATETIME,
    "lastNote" TEXT,
    "totalAdded" INTEGER NOT NULL DEFAULT 0,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
);

-- CreateIndex
CREATE INDEX "LinkedInPost_ownerId_url_idx" ON "LinkedInPost"("ownerId", "url");

-- CreateIndex
CREATE INDEX "LinkedInPost_ownerId_status_idx" ON "LinkedInPost"("ownerId", "status");

-- CreateIndex
CREATE INDEX "LinkedInPostFeed_ownerId_idx" ON "LinkedInPostFeed"("ownerId");

