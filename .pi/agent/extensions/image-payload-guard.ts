/**
 * Image Payload Guard
 *
 * Prevents HTTP 413 (payload_too_large_error) in image-heavy Pi sessions without
 * dropping conversation context or visual review quality:
 *  1. `tool_result`: compresses large tool images (e.g. 1920x1080 lossless PNGs)
 *     into high-detail JPEG right on ingest so session files stay small.
 *  2. `context`: non-destructively deduplicates re-reads, supersedes older review
 *     iterations of the same frame/sheet, normalizes legacy oversize images, and
 *     downgrades older images to thumbnails while keeping recent frames crisp.
 */

import { createHash } from "node:crypto";
import type { ExtensionAPI, ExtensionContext, ResizedImage } from "@earendil-works/pi-coding-agent";
import { formatDimensionNote, resizeImage } from "@earendil-works/pi-coding-agent";

function envNumber(name: string, fallback: number): number {
	const raw = process.env[name];
	if (!raw) return fallback;
	const parsed = Number(raw);
	return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

const DISABLED = process.env.PI_IMG_GUARD_OFF === "1";

const INGEST_MAX_DIM = envNumber("PI_IMG_INGEST_MAX_DIM", 1600);
const INGEST_MAX_BYTES = envNumber("PI_IMG_INGEST_MAX_BYTES", 450 * 1024);
const INGEST_JPEG_QUALITY = envNumber("PI_IMG_INGEST_QUALITY", 82);

const SOFT_BUDGET_BYTES = envNumber("PI_IMG_SOFT_BUDGET_MB", 18) * 1024 * 1024;
const TARGET_BUDGET_BYTES = envNumber("PI_IMG_TARGET_BUDGET_MB", 10) * 1024 * 1024;
const HARD_BUDGET_BYTES = envNumber("PI_IMG_HARD_BUDGET_MB", 24) * 1024 * 1024;
const KEEP_RECENT_FULL = Math.floor(envNumber("PI_IMG_KEEP_RECENT", 6));

const THUMB_MAX_DIM = envNumber("PI_IMG_THUMB_MAX_DIM", 768);
const THUMB_MAX_BYTES = envNumber("PI_IMG_THUMB_MAX_BYTES", 90 * 1024);
const THUMB_JPEG_QUALITY = envNumber("PI_IMG_THUMB_QUALITY", 68);

const MAX_CACHE_ENTRIES = 256;
const STILLS_SERIES_RE = /^(.*\/stills)\/k\d+\/((?:f_\d+|sheet_\d+)\.(?:png|jpe?g|webp))$/i;

type CompressionTier = "ingest" | "thumb";

interface ImageSlot {
	msgIdx: number;
	partIdx: number;
	dataLen: number;
	mimeType: string;
	path?: string;
	seriesKey?: string;
	removed: boolean;
}

interface ImagePartLike {
	type: "image";
	data: string;
	mimeType: string;
}

interface TextPartLike {
	type: "text";
	text: string;
}

const compressionCache = new Map<string, ResizedImage | null>();

function cacheGet(key: string): ResizedImage | null | undefined {
	if (!compressionCache.has(key)) return undefined;
	const hit = compressionCache.get(key);
	// Refresh LRU order so active session images remain hot across turns.
	compressionCache.delete(key);
	compressionCache.set(key, hit ?? null);
	return hit ?? null;
}

function cacheSet(key: string, value: ResizedImage | null): void {
	if (compressionCache.has(key)) {
		compressionCache.delete(key);
	} else if (compressionCache.size >= MAX_CACHE_ENTRIES) {
		const oldestKey = compressionCache.keys().next().value;
		if (oldestKey !== undefined) compressionCache.delete(oldestKey);
	}
	compressionCache.set(key, value);
}

async function compressImageBase64(
	data: string,
	mimeType: string,
	tier: CompressionTier,
): Promise<ResizedImage | null> {
	const digest = createHash("sha256").update(data).digest("hex");
	const cacheKey = `${tier}:${digest}`;
	const cached = cacheGet(cacheKey);
	if (cached !== undefined) return cached;

	const opts =
		tier === "ingest"
			? {
					maxWidth: INGEST_MAX_DIM,
					maxHeight: INGEST_MAX_DIM,
					maxBytes: INGEST_MAX_BYTES,
					jpegQuality: INGEST_JPEG_QUALITY,
				}
			: {
					maxWidth: THUMB_MAX_DIM,
					maxHeight: THUMB_MAX_DIM,
					maxBytes: THUMB_MAX_BYTES,
					jpegQuality: THUMB_JPEG_QUALITY,
				};

	const resized = await resizeImage(Buffer.from(data, "base64"), mimeType, opts);
	const accepted = resized && resized.data.length < data.length ? resized : null;
	cacheSet(cacheKey, accepted);
	return accepted;
}

function extractSeriesKey(filePath: string | undefined): string | undefined {
	if (!filePath) return undefined;
	const match = STILLS_SERIES_RE.exec(filePath);
	return match ? `${match[1]}/${match[2]}` : undefined;
}

function formatMB(bytes: number): string {
	return `${(bytes / (1024 * 1024)).toFixed(1)}MB`;
}

function clearStatus(ctx: ExtensionContext): void {
	if (ctx.hasUI) ctx.ui.setStatus("image-guard", undefined);
}

function isImagePart(part: unknown): part is ImagePartLike {
	return (
		typeof part === "object" &&
		part !== null &&
		(part as { type?: unknown }).type === "image" &&
		typeof (part as { data?: unknown }).data === "string" &&
		typeof (part as { mimeType?: unknown }).mimeType === "string"
	);
}

function isTextPart(part: unknown): part is TextPartLike {
	return (
		typeof part === "object" &&
		part !== null &&
		(part as { type?: unknown }).type === "text" &&
		typeof (part as { text?: unknown }).text === "string"
	);
}

function updateNoteText(
	existingText: string,
	mimeChanges: Array<{ from: string; to: string }>,
	dimensionNotes: string[],
): string {
	let text = existingText;
	for (const change of mimeChanges) {
		if (change.from !== change.to) {
			text = text.replace(`[${change.from}]`, `[${change.to}]`);
		}
	}
	for (const note of dimensionNotes) {
		if (note && !text.includes(note)) {
			text = text ? `${text}\n${note}` : note;
		}
	}
	return text;
}

export default function imagePayloadGuard(pi: ExtensionAPI): void {
	if (DISABLED) return;

	pi.on("session_start", (_event, ctx) => {
		clearStatus(ctx);
	});

	pi.on("tool_result", async (event) => {
		if (event.isError || !Array.isArray(event.content)) return undefined;
		if (!event.content.some((part) => isImagePart(part))) return undefined;

		let changed = false;
		const mimeChanges: Array<{ from: string; to: string }> = [];
		const dimensionNotes: string[] = [];
		const nextContent = event.content.map((part) => ({ ...part }));

		for (let i = 0; i < nextContent.length; i++) {
			const part = nextContent[i];
			if (!isImagePart(part) || part.data.length <= INGEST_MAX_BYTES) continue;

			const resized = await compressImageBase64(part.data, part.mimeType, "ingest");
			if (!resized) continue;

			changed = true;
			mimeChanges.push({ from: part.mimeType, to: resized.mimeType });
			const dimNote = formatDimensionNote(resized);
			if (dimNote) dimensionNotes.push(dimNote);

			nextContent[i] = {
				type: "image",
				data: resized.data,
				mimeType: resized.mimeType,
			};
		}

		if (!changed) return undefined;

		let updatedText = "";
		const firstTextIdx = nextContent.findIndex((part) => isTextPart(part));
		if (firstTextIdx >= 0) {
			const textPart = nextContent[firstTextIdx] as TextPartLike;
			updatedText = updateNoteText(textPart.text, mimeChanges, dimensionNotes);
			nextContent[firstTextIdx] = { type: "text", text: updatedText };
		} else if (dimensionNotes.length > 0) {
			updatedText = updateNoteText("", mimeChanges, dimensionNotes);
			nextContent.unshift({ type: "text", text: updatedText });
		}

		if (
			event.toolName === "read" &&
			typeof event.structuredContent === "object" &&
			event.structuredContent !== null &&
			!Array.isArray(event.structuredContent) &&
			(event.structuredContent as { type?: unknown }).type === "image"
		) {
			const updatedImg = nextContent.find((part) => isImagePart(part));
			if (updatedImg) {
				return {
					content: nextContent,
					structuredContent: {
						type: "image",
						data: updatedImg.data,
						mimeType: updatedImg.mimeType,
						note: updatedText,
					},
				};
			}
		}

		return { content: nextContent };
	});

	pi.on("context", async (event, ctx) => {
		const messages = event.messages;
		const toolCallPaths = new Map<string, string>();
		const slots: ImageSlot[] = [];

		for (let msgIdx = 0; msgIdx < messages.length; msgIdx++) {
			const msg = messages[msgIdx] as unknown as Record<string, unknown>;
			const role = msg.role;
			const content = msg.content;
			if (!Array.isArray(content)) continue;

			if (role === "assistant") {
				for (const part of content) {
					if (
						typeof part === "object" &&
						part !== null &&
						(part as { type?: unknown }).type === "toolCall" &&
						typeof (part as { id?: unknown }).id === "string"
					) {
						const args = (part as { arguments?: Record<string, unknown> }).arguments;
						if (args && typeof args.path === "string") {
							toolCallPaths.set((part as { id: string }).id, args.path);
						}
					}
				}
				continue;
			}

			if (role !== "toolResult" && role !== "user") continue;

			const path =
				role === "toolResult" && typeof msg.toolCallId === "string"
					? toolCallPaths.get(msg.toolCallId)
					: undefined;
			const seriesKey = extractSeriesKey(path);

			for (let partIdx = 0; partIdx < content.length; partIdx++) {
				const part = content[partIdx];
				if (!isImagePart(part)) continue;
				slots.push({
					msgIdx,
					partIdx,
					dataLen: part.data.length,
					mimeType: part.mimeType,
					path,
					seriesKey,
					removed: false,
				});
			}
		}

		const beforeBytes = slots.reduce((sum, slot) => sum + slot.dataLen, 0);
		if (beforeBytes <= SOFT_BUDGET_BYTES) {
			clearStatus(ctx);
			return undefined;
		}

		let totalBytes = beforeBytes;
		const latestByPath = new Map<string, number>();
		const latestBySeries = new Map<string, number>();
		for (let i = 0; i < slots.length; i++) {
			const slot = slots[i];
			if (slot.path) latestByPath.set(slot.path, i);
			if (slot.seriesKey) latestBySeries.set(slot.seriesKey, i);
		}

		// Pass A: Deduplicate re-reads and supersede earlier review rounds of the same frame/sheet.
		for (let i = 0; i < slots.length; i++) {
			const slot = slots[i];
			const msg = messages[slot.msgIdx] as unknown as { content: unknown[] };

			if (slot.path && latestByPath.get(slot.path) !== i) {
				msg.content[slot.partIdx] = {
					type: "text",
					text: `[Image deduplicated: ${slot.path} — newer read appears later in conversation]`,
				};
				totalBytes -= slot.dataLen;
				slot.removed = true;
				continue;
			}

			if (slot.seriesKey && latestBySeries.get(slot.seriesKey) !== i) {
				const newerSlot = slots[latestBySeries.get(slot.seriesKey)!];
				if (newerSlot.path && slot.path && newerSlot.path !== slot.path) {
					msg.content[slot.partIdx] = {
						type: "text",
						text: `[Image superseded: ${slot.path} replaced by ${newerSlot.path} — review notes preserved; call read if old frame needed]`,
					};
					totalBytes -= slot.dataLen;
					slot.removed = true;
				}
			}
		}

		// Pass B: Normalize legacy oversize images already persisted before this extension was active.
		if (totalBytes > TARGET_BUDGET_BYTES) {
			for (const slot of slots) {
				if (slot.removed || slot.dataLen <= INGEST_MAX_BYTES) continue;
				const msg = messages[slot.msgIdx] as unknown as { content: unknown[] };
				const part = msg.content[slot.partIdx];
				if (!isImagePart(part)) continue;

				const resized = await compressImageBase64(part.data, part.mimeType, "ingest");
				if (!resized) continue;

				totalBytes -= slot.dataLen - resized.data.length;
				slot.dataLen = resized.data.length;
				slot.mimeType = resized.mimeType;
				msg.content[slot.partIdx] = {
					type: "image",
					data: resized.data,
					mimeType: resized.mimeType,
				};
			}
		}

		// Pass C: Downgrade older remaining images to visual thumbnails while keeping recent ones full-res.
		if (totalBytes > TARGET_BUDGET_BYTES) {
			const activeSlots = slots.filter((slot) => !slot.removed);
			const downgradeCutoff = Math.max(0, activeSlots.length - KEEP_RECENT_FULL);
			for (let i = 0; i < downgradeCutoff; i++) {
				if (totalBytes <= TARGET_BUDGET_BYTES) break;
				const slot = activeSlots[i];
				if (slot.dataLen <= THUMB_MAX_BYTES) continue;

				const msg = messages[slot.msgIdx] as unknown as { content: unknown[] };
				const part = msg.content[slot.partIdx];
				if (!isImagePart(part)) continue;

				const resized = await compressImageBase64(part.data, part.mimeType, "thumb");
				if (!resized) continue;

				totalBytes -= slot.dataLen - resized.data.length;
				slot.dataLen = resized.data.length;
				slot.mimeType = resized.mimeType;
				msg.content[slot.partIdx] = {
					type: "image",
					data: resized.data,
					mimeType: resized.mimeType,
				};
			}
		}

		// Pass D: Hard ceiling eviction if even thumbnails exceed the safe gateway limit.
		if (totalBytes > HARD_BUDGET_BYTES) {
			const activeSlots = slots.filter((slot) => !slot.removed);
			const evictCutoff = Math.max(0, activeSlots.length - 2);
			for (let i = 0; i < evictCutoff; i++) {
				if (totalBytes <= HARD_BUDGET_BYTES) break;
				const slot = activeSlots[i];
				const msg = messages[slot.msgIdx] as unknown as { content: unknown[] };
				const suffix = slot.path ? `: ${slot.path}` : "";
				msg.content[slot.partIdx] = {
					type: "text",
					text: `[Image omitted to prevent HTTP 413 payload limit${suffix} — call read to re-inspect]`,
				};
				totalBytes -= slot.dataLen;
				slot.removed = true;
			}
		}

		const remainingCount = slots.filter((slot) => !slot.removed).length;
		if (ctx.hasUI) {
			ctx.ui.setStatus(
				"image-guard",
				`img guard: ${formatMB(beforeBytes)}→${formatMB(totalBytes)} (${remainingCount} imgs)`,
			);
		}

		return { messages };
	});
}
