-- CreateTable
CREATE TABLE "LinkedInPost" (
    "id" TEXT NOT NULL,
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
    "publishedAt" TIMESTAMP(3),
    "status" TEXT NOT NULL DEFAULT 'new',
    "note" TEXT,
    "aiComment" TEXT,
    "aiDm" TEXT,
    "aiAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "LinkedInPost_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "LinkedInPostFeed" (
    "id" TEXT NOT NULL,
    "ownerId" TEXT,
    "name" TEXT NOT NULL,
    "rssUrl" TEXT NOT NULL,
    "include" TEXT NOT NULL DEFAULT '[]',
    "exclude" TEXT NOT NULL DEFAULT '[]',
    "enabled" BOOLEAN NOT NULL DEFAULT true,
    "lastFetchAt" TIMESTAMP(3),
    "lastNote" TEXT,
    "totalAdded" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "LinkedInPostFeed_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "LinkedInPost_ownerId_url_idx" ON "LinkedInPost"("ownerId", "url");

-- CreateIndex
CREATE INDEX "LinkedInPost_ownerId_status_idx" ON "LinkedInPost"("ownerId", "status");

-- CreateIndex
CREATE INDEX "LinkedInPostFeed_ownerId_idx" ON "LinkedInPostFeed"("ownerId");

