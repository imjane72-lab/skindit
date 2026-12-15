-- AI 분석 결과 캐시 테이블 (같은 사용자·같은 입력 → 같은 결과, app/api/analyze/route.ts)

-- CreateTable
CREATE TABLE "analysis_cache" (
    "id" TEXT NOT NULL,
    "user_id" TEXT NOT NULL,
    "key" TEXT NOT NULL,
    "text" TEXT NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "analysis_cache_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "analysis_cache_user_id_key_key" ON "analysis_cache"("user_id", "key");

-- AddForeignKey
ALTER TABLE "analysis_cache" ADD CONSTRAINT "analysis_cache_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;
