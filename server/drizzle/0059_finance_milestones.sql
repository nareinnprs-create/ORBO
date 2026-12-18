ALTER TABLE "responsibilities" ADD COLUMN "milestones" jsonb DEFAULT '[]'::jsonb NOT NULL;
