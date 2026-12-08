ALTER TABLE "api_keys" ADD COLUMN "can_change_customer_email" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "customer_aliases" ADD COLUMN "kind" text DEFAULT 'rename' NOT NULL;