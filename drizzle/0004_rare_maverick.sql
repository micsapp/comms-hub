CREATE TABLE `knowledge_document_assistants` (
	`document_id` text NOT NULL,
	`assistant_id` text NOT NULL,
	`created_at` integer DEFAULT (unixepoch() * 1000) NOT NULL,
	FOREIGN KEY (`document_id`) REFERENCES `knowledge_documents`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`assistant_id`) REFERENCES `assistants`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE UNIQUE INDEX `knowledge_doc_assistants_idx` ON `knowledge_document_assistants` (`document_id`,`assistant_id`);--> statement-breakpoint
CREATE INDEX `knowledge_assistant_docs_idx` ON `knowledge_document_assistants` (`assistant_id`);--> statement-breakpoint
INSERT INTO `knowledge_document_assistants` (`document_id`, `assistant_id`, `created_at`)
SELECT `id`, `assistant_id`, `created_at` FROM `knowledge_documents`;--> statement-breakpoint
PRAGMA foreign_keys=OFF;--> statement-breakpoint
CREATE TABLE `__new_knowledge_chunks` (
	`id` text PRIMARY KEY NOT NULL,
	`document_id` text NOT NULL,
	`ord` integer NOT NULL,
	`text` text NOT NULL,
	`embedding` text NOT NULL,
	`embedding_model` text NOT NULL,
	`created_at` integer DEFAULT (unixepoch() * 1000) NOT NULL,
	FOREIGN KEY (`document_id`) REFERENCES `knowledge_documents`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
INSERT INTO `__new_knowledge_chunks`("id", "document_id", "ord", "text", "embedding", "embedding_model", "created_at") SELECT "id", "document_id", "ord", "text", "embedding", "embedding_model", "created_at" FROM `knowledge_chunks`;--> statement-breakpoint
DROP TABLE `knowledge_chunks`;--> statement-breakpoint
ALTER TABLE `__new_knowledge_chunks` RENAME TO `knowledge_chunks`;--> statement-breakpoint
PRAGMA foreign_keys=ON;--> statement-breakpoint
CREATE UNIQUE INDEX `knowledge_chunks_doc_ord_idx` ON `knowledge_chunks` (`document_id`,`ord`);--> statement-breakpoint
CREATE INDEX `knowledge_chunks_model_idx` ON `knowledge_chunks` (`embedding_model`);--> statement-breakpoint
CREATE TABLE `__new_knowledge_documents` (
	`id` text PRIMARY KEY NOT NULL,
	`org_id` text NOT NULL,
	`title` text NOT NULL,
	`filename` text NOT NULL,
	`media_type` text NOT NULL,
	`size_bytes` integer NOT NULL,
	`sha256` text NOT NULL,
	`char_count` integer NOT NULL,
	`chunk_count` integer NOT NULL,
	`embedding_model` text NOT NULL,
	`created_at` integer DEFAULT (unixepoch() * 1000) NOT NULL,
	FOREIGN KEY (`org_id`) REFERENCES `orgs`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
INSERT INTO `__new_knowledge_documents`("id", "org_id", "title", "filename", "media_type", "size_bytes", "sha256", "char_count", "chunk_count", "embedding_model", "created_at") SELECT "id", "org_id", "title", "filename", "media_type", "size_bytes", "sha256", "char_count", "chunk_count", "embedding_model", "created_at" FROM `knowledge_documents`;--> statement-breakpoint
DROP TABLE `knowledge_documents`;--> statement-breakpoint
ALTER TABLE `__new_knowledge_documents` RENAME TO `knowledge_documents`;--> statement-breakpoint
CREATE UNIQUE INDEX `knowledge_docs_org_hash_idx` ON `knowledge_documents` (`org_id`,`sha256`);--> statement-breakpoint
CREATE INDEX `knowledge_docs_org_idx` ON `knowledge_documents` (`org_id`);
