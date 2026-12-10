CREATE TABLE "push_attempts" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"push_id" uuid NOT NULL,
	"outcome" text NOT NULL,
	"provider" text NOT NULL,
	"status_code" integer,
	"error_code" text,
	"provider_message_id" text,
	"detail" text,
	"duration_ms" integer NOT NULL,
	"created_at" timestamp (3) with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp (3) with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "push_attempts_outcome_known" CHECK ("push_attempts"."outcome" in ('sent', 'deferred', 'rejected', 'unregistered', 'invalid_token', 'not_configured'))
);

CREATE TABLE "pushes" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"producer" text NOT NULL,
	"request_id" uuid NOT NULL,
	"device_id" text NOT NULL,
	"platform" text NOT NULL,
	"token" text,
	"title" text,
	"body" text,
	"data" jsonb,
	"tags" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"status" text DEFAULT 'queued' NOT NULL,
	"failure_reason" text,
	"sent_at" timestamp (3) with time zone,
	"failed_at" timestamp (3) with time zone,
	"created_at" timestamp (3) with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp (3) with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "pushes_platform_known" CHECK ("pushes"."platform" in ('android', 'ios')),
	CONSTRAINT "pushes_status_known" CHECK ("pushes"."status" in ('queued', 'sent', 'failed')),
	CONSTRAINT "pushes_failure_reason_known" CHECK ("pushes"."failure_reason" is null or "pushes"."failure_reason" in ('unregistered', 'invalid_token', 'rejected', 'not_configured', 'attempts_exhausted', 'retry_limit_reached'))
);

ALTER TABLE "push_attempts" ADD CONSTRAINT "push_attempts_push_id_pushes_id_fk" FOREIGN KEY ("push_id") REFERENCES "public"."pushes"("id") ON DELETE cascade ON UPDATE no action;
CREATE INDEX "push_attempts_push_id_created_at_idx" ON "push_attempts" USING btree ("push_id","created_at");
CREATE UNIQUE INDEX "pushes_producer_request_id_key" ON "pushes" USING btree ("producer","request_id");