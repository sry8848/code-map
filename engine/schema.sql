CREATE TABLE `blocks` (
	`block_id` text PRIMARY KEY NOT NULL,
	`kind` text NOT NULL,
	`name` text NOT NULL,
	`file_path` text NOT NULL,
	`ranges_json` text NOT NULL,
	`signature` text,
	`has_body` integer,
	`digest` text NOT NULL,
	`explanation_json` text
);

CREATE INDEX `idx_blocks_name` ON `blocks` (`name`);
CREATE INDEX `idx_blocks_file` ON `blocks` (`file_path`);
CREATE TABLE `call_edges` (
	`caller_block_id` text NOT NULL,
	`edge_index` integer NOT NULL,
	`callee_block_id` text NOT NULL,
	`range_index` integer NOT NULL,
	`rel_line` integer NOT NULL,
	`line` integer NOT NULL,
	`start_col` integer NOT NULL,
	`end_col` integer NOT NULL,
	PRIMARY KEY(`caller_block_id`, `edge_index`)
);

CREATE INDEX `idx_call_edges_callee` ON `call_edges` (`callee_block_id`);
CREATE TABLE `impl_edges` (
	`base_method_id` text NOT NULL,
	`impl_method_id` text NOT NULL,
	PRIMARY KEY(`base_method_id`, `impl_method_id`)
);

CREATE INDEX `idx_impl_edges_impl` ON `impl_edges` (`impl_method_id`);
