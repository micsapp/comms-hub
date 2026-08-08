CREATE TABLE `knowledge_chunks` (
	`id` text PRIMARY KEY NOT NULL,
	`document_id` text NOT NULL,
	`assistant_id` text NOT NULL,
	`ord` integer NOT NULL,
	`text` text NOT NULL,
	`embedding` text NOT NULL,
	`embedding_model` text NOT NULL,
	`created_at` integer DEFAULT (unixepoch() * 1000) NOT NULL,
	FOREIGN KEY (`document_id`) REFERENCES `knowledge_documents`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`assistant_id`) REFERENCES `assistants`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE UNIQUE INDEX `knowledge_chunks_doc_ord_idx` ON `knowledge_chunks` (`document_id`,`ord`);--> statement-breakpoint
CREATE INDEX `knowledge_chunks_assistant_model_idx` ON `knowledge_chunks` (`assistant_id`,`embedding_model`);--> statement-breakpoint
CREATE TABLE `knowledge_documents` (
	`id` text PRIMARY KEY NOT NULL,
	`org_id` text NOT NULL,
	`assistant_id` text NOT NULL,
	`title` text NOT NULL,
	`filename` text NOT NULL,
	`media_type` text NOT NULL,
	`size_bytes` integer NOT NULL,
	`sha256` text NOT NULL,
	`char_count` integer NOT NULL,
	`chunk_count` integer NOT NULL,
	`embedding_model` text NOT NULL,
	`created_at` integer DEFAULT (unixepoch() * 1000) NOT NULL,
	FOREIGN KEY (`org_id`) REFERENCES `orgs`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`assistant_id`) REFERENCES `assistants`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE UNIQUE INDEX `knowledge_docs_assistant_hash_idx` ON `knowledge_documents` (`assistant_id`,`sha256`);--> statement-breakpoint
CREATE INDEX `knowledge_docs_org_idx` ON `knowledge_documents` (`org_id`);