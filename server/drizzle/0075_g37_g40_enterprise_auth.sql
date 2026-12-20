CREATE TABLE "seat_assignments" (
	"subject_kind" text NOT NULL,
	"subject_id" text DEFAULT '' NOT NULL,
	"seats" integer DEFAULT 0 NOT NULL,
	"updated_by" text,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "seat_assignments_subject_kind_subject_id_pk" PRIMARY KEY("subject_kind","subject_id"),
	CONSTRAINT "seat_assignments_subject_kind_check" CHECK ("subject_kind" IN ('org', 'user')),
	CONSTRAINT "seat_assignments_seats_check" CHECK ("seats" >= 0)
);
--> statement-breakpoint
CREATE TABLE "spend_caps" (
	"subject_kind" text NOT NULL,
	"subject_id" text DEFAULT '' NOT NULL,
	"limit_micros" bigint,
	"updated_by" text,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "spend_caps_subject_kind_subject_id_pk" PRIMARY KEY("subject_kind","subject_id"),
	CONSTRAINT "spend_caps_subject_kind_check" CHECK ("subject_kind" IN ('org', 'user')),
	CONSTRAINT "spend_caps_limit_check" CHECK ("limit_micros" IS NULL OR "limit_micros" >= 0)
);
--> statement-breakpoint
CREATE TABLE "trial_grants" (
	"id" text PRIMARY KEY NOT NULL,
	"subject_kind" text NOT NULL,
	"subject_id" text DEFAULT '' NOT NULL,
	"seats" integer DEFAULT 0 NOT NULL,
	"spend_limit_micros" bigint,
	"expires_at" timestamp with time zone NOT NULL,
	"granted_by" text,
	"revoked_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "trial_grants_subject_kind_check" CHECK ("subject_kind" IN ('org', 'user')),
	CONSTRAINT "trial_grants_seats_check" CHECK ("seats" >= 0)
);
--> statement-breakpoint
CREATE INDEX "trial_grants_subject_idx" ON "trial_grants" USING btree ("subject_kind","subject_id");
--> statement-breakpoint
CREATE TABLE "service_accounts" (
	"id" text PRIMARY KEY NOT NULL,
	"name" text NOT NULL,
	"description" text,
	"owner_user_id" text,
	"token_hash" text NOT NULL,
	"token_prefix" text NOT NULL,
	"scopes" text[] DEFAULT ARRAY['read']::text[] NOT NULL,
	"enabled" boolean DEFAULT true NOT NULL,
	"created_by" text,
	"last_used_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "service_accounts_token_hash_unique" UNIQUE("token_hash"),
	CONSTRAINT "service_accounts_scopes_check" CHECK (cardinality("scopes") >= 1)
);
--> statement-breakpoint
CREATE TABLE "org_policies" (
	"key" text PRIMARY KEY NOT NULL,
	"value" text NOT NULL,
	"updated_by" text,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "passkeys" (
	"id" text PRIMARY KEY NOT NULL,
	"user_id" text NOT NULL,
	"name" text NOT NULL,
	"credential_id" text NOT NULL,
	"public_key" text NOT NULL,
	"counter" integer DEFAULT 0 NOT NULL,
	"transports" text[] DEFAULT ARRAY[]::text[] NOT NULL,
	"last_used_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX "passkeys_credential_id_idx" ON "passkeys" USING btree ("credential_id");
--> statement-breakpoint
CREATE INDEX "passkeys_user_idx" ON "passkeys" USING btree ("user_id");
--> statement-breakpoint
CREATE TABLE "passkey_challenges" (
	"id" text PRIMARY KEY NOT NULL,
	"user_id" text NOT NULL,
	"purpose" text NOT NULL,
	"challenge" text NOT NULL,
	"rp_id" text NOT NULL,
	"origin" text NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"consumed_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX "passkey_challenges_user_idx" ON "passkey_challenges" USING btree ("user_id","challenge");
