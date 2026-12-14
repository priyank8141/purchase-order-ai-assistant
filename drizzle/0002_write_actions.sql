CREATE TYPE "public"."action_status" AS ENUM('pending', 'confirmed', 'cancelled', 'expired', 'stale');--> statement-breakpoint
CREATE TABLE "audit_log" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"action_id" uuid NOT NULL,
	"conversation_id" uuid NOT NULL,
	"role" "user_role" NOT NULL,
	"po_id" integer NOT NULL,
	"po_number" text NOT NULL,
	"old_value" text NOT NULL,
	"new_value" text NOT NULL,
	"reason" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "audit_log_action_id_unique" UNIQUE("action_id")
);
--> statement-breakpoint
CREATE TABLE "pending_actions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"conversation_id" uuid NOT NULL,
	"action_type" text NOT NULL,
	"po_id" integer NOT NULL,
	"po_number" text NOT NULL,
	"old_value" text NOT NULL,
	"new_value" text NOT NULL,
	"reason" text,
	"status" "action_status" DEFAULT 'pending' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"decided_at" timestamp with time zone,
	"error" text
);
--> statement-breakpoint
ALTER TABLE "pending_actions" ADD CONSTRAINT "pending_actions_conversation_id_conversations_id_fk" FOREIGN KEY ("conversation_id") REFERENCES "public"."conversations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "pending_actions_created_idx" ON "pending_actions" USING btree ("created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "pending_actions_one_open_idx" ON "pending_actions" USING btree ("conversation_id") WHERE "pending_actions"."status" = 'pending';