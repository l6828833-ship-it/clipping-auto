// server/_core/index.ts
import "dotenv/config";
import express2 from "express";
import { createServer } from "http";
import net from "net";
import { createExpressMiddleware } from "@trpc/server/adapters/express";
import { totalmem, tmpdir as systemTmpdir } from "os";
import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { registerMediaUpload } from "../server/media-upload.mjs";
import { registerSocialPublishing } from "../server/social-publishing.mjs";
import { facePanelCrop, gamingPanelFilter, gamingSplitPlan, montageCaptionStyle, montageFilters, planSplit, splitKind } from "../server/montage.mjs";
import { AI_VIDEO_STYLES, OWNABLE_CAPTION_FIELDS, VIDEO_STYLES, VIDEO_STYLE_IDS, allowsAutoGaming } from "../shared/video-styles.mjs";
import { cutSeconds, detectCuts, keepExpression, normaliseCuts, protectedMoments, shiftTimed } from "../server/cuts.mjs";
import { buildClipStylePrompt, buildHighlightPrompts, buildJudgePrompt, clipCountFor, countOnPeaks, detectTextLanguage, filterSpeechHighlights, formatTimedTranscript, highlightsOverlap, replayPeaks, snapHighlights, soundEvents, transcriptLines, transcriptSignalRules, transcriptWindows, voiceCount } from "../server/highlights.mjs";
import { soundActivity } from "../server/auto-editor.mjs";
import { buildAssFile, cleanWord, DEFAULT_CAPTION_STYLE, CAPTION_PRESET_IDS } from "../shared/captions.mjs";
import { MAX_ANALYSIS_RANGE_SECONDS, parseAnalysisTime, wordsWithinRange } from "../shared/analysis-range.mjs";
import { registerReelRoutes } from "../server/reels.mjs";
import { registerNativeYouTube } from "../server/native-youtube.mjs";
import { readSupabaseAuthConfig, registerSupabaseAuth } from "../server/supabase-auth.mjs";
import { GroqTranscriptionError, groqWords, speechProvider, transcriptionKeywords } from "../server/hosted-stt.mjs";
import { readMediaEvidence, hostedAnalysisSlice, frameContent, frameReaction, reactionContent, MEDIA_EDITOR_RULES, verifyVisualHighlights, withinBudget } from "../server/media-evidence.mjs";
import { downloadWithYouTubeWorker, kickListFromWorker, registerYouTubeWorker, workerLink, workerTakesLinks, youtubeWorkerAlive } from "../server/youtube-worker.mjs";
import { findKickStream, KickError } from "../server/kick.mjs";
import { kickChannel, kickRecording, kickRecordingName } from "../shared/kick.mjs";
import { fetchToFile, removeStored, signedLink, storageEnabled, storedInfo, storeFile, streamStoredMedia } from "../server/object-storage.mjs";
import { pipeline as nodePipeline } from "node:stream/promises";

// shared/const.ts
var COOKIE_NAME = "app_session_id";
var ONE_YEAR_MS = 1e3 * 60 * 60 * 24 * 365;
var AXIOS_TIMEOUT_MS = 3e4;
var UNAUTHED_ERR_MSG = "Please login (10001)";
var NOT_ADMIN_ERR_MSG = "You do not have required permission (10002)";
var OAUTH_STATE_COOKIE = "__Host-oauth_state";
var decodeOAuthState = (state) => {
  let decoded;
  try {
    decoded = atob(state);
  } catch {
    return { redirectUri: "" };
  }
  try {
    const parsed = JSON.parse(decoded);
    if (parsed && typeof parsed.redirectUri === "string") return parsed;
  } catch {
  }
  return { redirectUri: decoded };
};

// server/_core/oauth.ts
import { parse as parseCookieHeader2 } from "cookie";

// server/db.ts
import { eq, desc, and, isNotNull, lt, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";

// drizzle/schema.ts
import { boolean, integer, jsonb, pgEnum, pgSchema, pgTable, real, serial, text, timestamp, varchar } from "drizzle-orm/pg-core";
/*
 * CLIP_MAKER_DB_SCHEMA puts every Clip Maker table and type in its own
 * Postgres schema (e.g. "clip_maker"), so the app can share a database with
 * another app whose tables have the same names. Unset: the default "public".
 */
var DB_SCHEMA = (() => {
  /* Default "clip_maker": the production database is shared with another app
   * that owns public."users". Set CLIP_MAKER_DB_SCHEMA=public to use the
   * public schema instead. */
  const name = process.env.CLIP_MAKER_DB_SCHEMA?.trim() || "clip_maker";
  if (name === "public") return null;
  if (!/^[a-z_][a-z0-9_]{0,62}$/.test(name)) throw new Error("CLIP_MAKER_DB_SCHEMA must be a lowercase name such as clip_maker.");
  return name;
})();
var appSchema = DB_SCHEMA ? pgSchema(DB_SCHEMA) : null;
var appEnum = appSchema ? (name, values) => appSchema.enum(name, values) : pgEnum;
var appTable = appSchema ? (name, columns) => appSchema.table(name, columns) : pgTable;
/** A table's name for SQL that takes it as text, such as pg_get_serial_sequence. */
var qualifiedTable = (name) => DB_SCHEMA ? `${DB_SCHEMA}.${name}` : name;
var userRole = appEnum("user_role", ["user", "admin"]);
var sourceType = appEnum("source_type", ["upload", "url"]);
var videoStatus = appEnum("video_status", ["pending", "transcribing", "analyzing", "done", "error"]);
var hostedStatus = appEnum("hosted_status", ["none", "downloading", "ready", "error"]);
var clipStatus = appEnum("clip_status", ["pending", "rendering", "done", "error"]);
var users = appTable("users", {
  id: serial("id").primaryKey(),
  openId: varchar("openId", { length: 64 }).notNull().unique(),
  name: text("name"),
  email: varchar("email", { length: 320 }),
  loginMethod: varchar("loginMethod", { length: 64 }),
  passwordHash: varchar("passwordHash", { length: 255 }),
  role: userRole("role").default("user").notNull(),
  createdAt: timestamp("createdAt", { withTimezone: true }).defaultNow().notNull(),
  updatedAt: timestamp("updatedAt", { withTimezone: true }).defaultNow().notNull(),
  lastSignedIn: timestamp("lastSignedIn", { withTimezone: true }).defaultNow().notNull()
});
var videos = appTable("videos", {
  id: serial("id").primaryKey(),
  userId: integer("userId").notNull(),
  title: varchar("title", { length: 512 }),
  sourceType: sourceType("sourceType").notNull(),
  sourceUrl: text("sourceUrl"),
  status: videoStatus("status").default("pending").notNull(),
  duration: real("duration"),
  transcript: text("transcript"),
  transcriptWords: jsonb("transcriptWords"),
  captionLanguage: varchar("captionLanguage", { length: 8 }).default("auto").notNull(),
  transcriptionEnabled: boolean("transcriptionEnabled").default(true).notNull(),
  sttCalls: integer("sttCalls").default(0).notNull(),
  sttSeconds: real("sttSeconds").default(0).notNull(),
  hostedStatus: hostedStatus("hostedStatus").default("none").notNull(),
  hostedUrl: text("hostedUrl"),
  hostProgress: integer("hostProgress").default(0).notNull(),
  hostedOffset: real("hostedOffset").default(0).notNull(),
  width: integer("width"),
  height: integer("height"),
  hostError: text("hostError"),
  createdAt: timestamp("createdAt", { withTimezone: true }).defaultNow().notNull(),
  updatedAt: timestamp("updatedAt", { withTimezone: true }).defaultNow().notNull()
});
var clips = appTable("clips", {
  id: serial("id").primaryKey(),
  videoId: integer("videoId").notNull(),
  userId: integer("userId").notNull(),
  title: varchar("title", { length: 512 }),
  startTime: real("startTime"),
  endTime: real("endTime"),
  engagementScore: real("engagementScore"),
  status: clipStatus("status").default("pending").notNull(),
  downloadUrl: text("downloadUrl"),
  thumbnailUrl: text("thumbnailUrl"),
  errorMessage: text("errorMessage"),
  zoom: real("zoom").default(1).notNull(),
  offsetX: real("offsetX").default(0).notNull(),
  offsetY: real("offsetY").default(0).notNull(),
  captionsEnabled: boolean("captionsEnabled").default(true).notNull(),
  framingSegments: jsonb("framingSegments"),
  music: jsonb("music"),
  scale: real("scale").default(1).notNull(),
  barColor: varchar("barColor", { length: 9 }).default("#000000").notNull(),
  textOverlays: jsonb("textOverlays"),
  /** Jump cuts: clip-relative ranges removed from the export. */
  cuts: jsonb("cuts"),
  /** Video style: { style, backgroundVideoId }. Null means Normal. */
  layout: jsonb("layout"),
  createdAt: timestamp("createdAt", { withTimezone: true }).defaultNow().notNull(),
  updatedAt: timestamp("updatedAt", { withTimezone: true }).defaultNow().notNull()
});
var subtitles = appTable("subtitles", {
  id: serial("id").primaryKey(),
  clipId: integer("clipId").notNull(),
  userId: integer("userId").notNull(),
  words: jsonb("words"),
  style: jsonb("style"),
  createdAt: timestamp("createdAt", { withTimezone: true }).defaultNow().notNull(),
  updatedAt: timestamp("updatedAt", { withTimezone: true }).defaultNow().notNull()
});

// server/_core/env.ts
var ENV = {
  // Custom email/password auth runs without a Manus app ID in standalone deployments.
  // Keep a stable non-empty identifier because the session verifier requires one.
  appId: process.env.VITE_APP_ID || "shortspro-ai",
  cookieSecret: process.env.JWT_SECRET ?? "",
  databaseUrl: process.env.DATABASE_URL ?? "",
  oAuthServerUrl: process.env.OAUTH_SERVER_URL ?? "",
  ownerOpenId: process.env.OWNER_OPEN_ID ?? "",
  isProduction: process.env.NODE_ENV === "production",
  forgeApiUrl: process.env.BUILT_IN_FORGE_API_URL ?? "",
  forgeApiKey: process.env.BUILT_IN_FORGE_API_KEY ?? ""
};

// server/db.ts
const supabaseAuth = readSupabaseAuthConfig(process.env);
var _db = null;
/**
 * Clip Maker's tables, created when they are missing (every statement is
 * "if not exists", so an existing database is left as it is). Only for a
 * named schema: a database using "public" is set up with npm run db:migrate.
 */
function schemaSetupSql(schema) {
  const q = `"${schema}"`;
  const type = (name, values) => `DO $$ BEGIN CREATE TYPE ${q}."${name}" AS ENUM (${values.map((v) => `'${v}'`).join(", ")}); EXCEPTION WHEN duplicate_object THEN NULL; END $$;`;
  const stamps = `"createdAt" timestamp with time zone DEFAULT now() NOT NULL, "updatedAt" timestamp with time zone DEFAULT now() NOT NULL`;
  return [
    `CREATE SCHEMA IF NOT EXISTS ${q}`,
    type("clip_status", ["pending", "rendering", "done", "error"]),
    type("hosted_status", ["none", "downloading", "ready", "error"]),
    type("source_type", ["upload", "url"]),
    type("user_role", ["user", "admin"]),
    type("video_status", ["pending", "transcribing", "analyzing", "done", "error"]),
    `CREATE TABLE IF NOT EXISTS ${q}."users" ("id" serial PRIMARY KEY NOT NULL, "openId" varchar(64) NOT NULL, "name" text, "email" varchar(320), "loginMethod" varchar(64), "passwordHash" varchar(255), "role" ${q}."user_role" DEFAULT 'user' NOT NULL, ${stamps}, "lastSignedIn" timestamp with time zone DEFAULT now() NOT NULL, CONSTRAINT "users_openId_unique" UNIQUE ("openId"))`,
    `CREATE TABLE IF NOT EXISTS ${q}."videos" ("id" serial PRIMARY KEY NOT NULL, "userId" integer NOT NULL, "title" varchar(512), "sourceType" ${q}."source_type" NOT NULL, "sourceUrl" text, "status" ${q}."video_status" DEFAULT 'pending' NOT NULL, "duration" real, "transcript" text, "transcriptWords" jsonb, "captionLanguage" varchar(8) DEFAULT 'auto' NOT NULL, "transcriptionEnabled" boolean DEFAULT true NOT NULL, "sttCalls" integer DEFAULT 0 NOT NULL, "sttSeconds" real DEFAULT 0 NOT NULL, "hostedStatus" ${q}."hosted_status" DEFAULT 'none' NOT NULL, "hostedUrl" text, "hostProgress" integer DEFAULT 0 NOT NULL, "hostedOffset" real DEFAULT 0 NOT NULL, "width" integer, "height" integer, "hostError" text, ${stamps})`,
    `CREATE TABLE IF NOT EXISTS ${q}."clips" ("id" serial PRIMARY KEY NOT NULL, "videoId" integer NOT NULL, "userId" integer NOT NULL, "title" varchar(512), "startTime" real, "endTime" real, "engagementScore" real, "status" ${q}."clip_status" DEFAULT 'pending' NOT NULL, "downloadUrl" text, "thumbnailUrl" text, "errorMessage" text, "zoom" real DEFAULT 1 NOT NULL, "offsetX" real DEFAULT 0 NOT NULL, "offsetY" real DEFAULT 0 NOT NULL, "captionsEnabled" boolean DEFAULT true NOT NULL, "framingSegments" jsonb, "music" jsonb, "scale" real DEFAULT 1 NOT NULL, "barColor" varchar(9) DEFAULT '#000000' NOT NULL, "textOverlays" jsonb, "cuts" jsonb, "layout" jsonb, ${stamps})`,
    `CREATE TABLE IF NOT EXISTS ${q}."subtitles" ("id" serial PRIMARY KEY NOT NULL, "clipId" integer NOT NULL, "userId" integer NOT NULL, "words" jsonb, "style" jsonb, ${stamps})`
  ];
}
var _dbReady = null;
async function getDb() {
  if (!process.env.DATABASE_URL) return null;
  /* One shared start-up: every early caller waits for the tables to exist. */
  if (!_dbReady) {
    _dbReady = (async () => {
      /* CLIP_MAKER_DB_POOL_MAX caps the connection pool. Only needed for a
       * local test database that accepts one connection at a time. */
      const poolMax = Number(process.env.CLIP_MAKER_DB_POOL_MAX);
      const db = Number.isInteger(poolMax) && poolMax > 0
        ? drizzle({ connection: { connectionString: process.env.DATABASE_URL, max: poolMax } })
        : drizzle(process.env.DATABASE_URL);
      /* An idle connection that drops (a pooler restart, a network blip) is
       * reported as an "error" event on the pool; with no listener Node
       * exits, losing every running import and render. */
      db.$client?.on?.("error", (error) => console.warn("[Database] Connection dropped:", error.message));
      if (DB_SCHEMA) {
        for (const statement of schemaSetupSql(DB_SCHEMA)) {
          await db.execute(sql.raw(statement));
        }
        console.log(`[Database] Using the "${DB_SCHEMA}" schema; its tables are ready.`);
      }
      /* Additive and idempotent, the same statements as migrations 0002 and
       * 0003, for a database that predates them. */
      await db.execute(sql`ALTER TABLE ${clips} ADD COLUMN IF NOT EXISTS "cuts" jsonb`).catch((error) => {
        console.warn("[Database] Could not add clips.cuts:", String(error?.message ?? error));
      });
      await db.execute(sql`ALTER TABLE ${clips} ADD COLUMN IF NOT EXISTS "layout" jsonb`).catch((error) => {
        console.warn("[Database] Could not add clips.layout:", String(error?.message ?? error));
      });
      return db;
    })().catch((error) => {
      console.warn("[Database] Could not set up the database:", String(error?.message ?? error));
      /* Try again on the next request rather than staying broken. */
      _dbReady = null;
      return null;
    });
  }
  return _dbReady;
}
async function upsertUser(user) {
  if (!user.openId) {
    throw new Error("User openId is required for upsert");
  }
  const db = await getDb();
  if (!db) {
      throw new Error("Database is not configured. Set DATABASE_URL to the Supabase PostgreSQL connection string.");
  }
  try {
    const values = {
      openId: user.openId
    };
    const updateSet = {};
    const textFields = ["name", "email", "loginMethod", "passwordHash"];
    const assignNullable = (field) => {
      const value = user[field];
      if (value === void 0) return;
      const normalized = value ?? null;
      values[field] = normalized;
      updateSet[field] = normalized;
    };
    textFields.forEach(assignNullable);
    if (user.lastSignedIn !== void 0) {
      values.lastSignedIn = user.lastSignedIn;
      updateSet.lastSignedIn = user.lastSignedIn;
    }
    if (user.role !== void 0) {
      values.role = user.role;
      updateSet.role = user.role;
    } else if (user.openId === ENV.ownerOpenId) {
      values.role = "admin";
      updateSet.role = "admin";
    }
    if (!values.lastSignedIn) {
      values.lastSignedIn = /* @__PURE__ */ new Date();
    }
    if (Object.keys(updateSet).length === 0) {
      updateSet.lastSignedIn = /* @__PURE__ */ new Date();
    }
    await db.insert(users).values(values).onConflictDoUpdate({
      target: users.openId,
      set: updateSet
    });
  } catch (error) {
    console.error("[Database] Failed to upsert user:", error);
    throw error;
  }
}
async function getUserByOpenId(openId) {
  const db = await getDb();
  if (!db) {
    console.warn("[Database] Cannot get user: database not available");
    return void 0;
  }
  const result = await db.select().from(users).where(eq(users.openId, openId)).limit(1);
  return result.length > 0 ? result[0] : void 0;
}
async function linkSupabaseUser(identity, loginMethod) {
  try {
    return await linkSupabaseUserOnce(identity, loginMethod);
  } catch (error) {
    /* "duplicate key ... users_pkey" on a new account means the counter that
     * numbers users is behind the rows already there, which happens after
     * rows are copied in from another database. Move it past the highest id
     * and try once more. */
    if (error?.code !== "23505" || error?.constraint !== "users_pkey") throw error;
    const db = await getDb();
    await db.execute(sql`SELECT setval(pg_get_serial_sequence(${qualifiedTable("users")}, 'id'), (SELECT COALESCE(MAX(id), 1) FROM ${users}))`);
    console.warn("[Auth] The users id counter was behind the table; moved it forward.");
    return linkSupabaseUserOnce(identity, loginMethod);
  }
}
async function linkSupabaseUserOnce(identity, loginMethod) {
  const db = await getDb();
  if (!db) throw new Error("Database is unavailable");
  const openId = `supabase:${identity.id}`;
  const now = new Date();
  return db.transaction(async (transaction) => {
    // Serialize first sign-ins for a verified email before claiming an existing account.
    await transaction.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${`clip-maker-auth:${identity.email}`}))`);
    const [linked] = await transaction.update(users)
      .set({ lastSignedIn: now })
      .where(eq(users.openId, openId)).returning();
    if (linked) return linked;

    const matches = await transaction.select().from(users)
      .where(sql`lower(btrim(${users.email})) = ${identity.email}`).limit(2).for("update");
    if (matches.length > 1 || matches[0]?.openId.startsWith("supabase:")) {
      throw new Error("Email matches multiple identities");
    }
    if (matches.length === 1) {
      // The numeric ID owns existing clips. Rotate the sign-in identity to retire old sessions.
      const [account] = await transaction.update(users)
        .set({ openId, loginMethod, passwordHash: null, updatedAt: now, lastSignedIn: now })
        .where(eq(users.id, matches[0].id)).returning();
      return account;
    }

    const displayName = identity.user_metadata?.full_name || identity.user_metadata?.name;
    const [account] = await transaction.insert(users).values({
      openId,
      email: identity.email,
      name: displayName?.trim().slice(0, 150) || identity.email.split("@")[0],
      loginMethod,
      lastSignedIn: now
    }).onConflictDoUpdate({ target: users.openId, set: { lastSignedIn: now } }).returning();
    return account;
  });
}
async function getUserByEmail(email, { passwordOnly = false } = {}) {
  const db = await getDb();
  if (!db) return void 0;
  const matchesEmail = eq(users.email, email);
  const condition = passwordOnly ? and(matchesEmail, isNotNull(users.passwordHash)) : matchesEmail;
  const result = await db.select().from(users).where(condition).limit(1);
  return result.length > 0 ? result[0] : void 0;
}
async function getUserById(id) {
  const db = await getDb();
  if (!db) return void 0;
  const result = await db.select().from(users).where(eq(users.id, id)).limit(1);
  return result.length > 0 ? result[0] : void 0;
}
async function updateUser(id, data) {
  const db = await getDb();
  if (!db) return;
  await db.update(users).set(data).where(eq(users.id, id));
}
async function createVideo(data) {
  const db = await getDb();
  if (!db) throw new Error("DB not available");
  const result = await db.insert(videos).values(data).returning({ id: videos.id });
  return result[0]?.id;
}
async function getVideosByUser(userId) {
  const db = await getDb();
  if (!db) return [];
  return db.select().from(videos).where(eq(videos.userId, userId)).orderBy(desc(videos.createdAt));
}
async function getVideoById(id, userId) {
  const db = await getDb();
  if (!db) return void 0;
  const result = await db.select().from(videos).where(and(eq(videos.id, id), eq(videos.userId, userId))).limit(1);
  return result.length > 0 ? result[0] : void 0;
}
async function updateVideo(id, data) {
  const db = await getDb();
  if (!db) return;
  /* Every write stamps the row, which is how a job shows it is still alive. */
  await db.update(videos).set({ ...data, updatedAt: new Date() }).where(eq(videos.id, id));
}
/**
 * Runs `task` while calling `beat` every half minute, so the row it works on
 * keeps a fresh timestamp for as long as the work is really going on.
 */
async function keepAlive(beat, task) {
  const timer = setInterval(() => { void Promise.resolve().then(beat).catch(() => {}); }, 3e4);
  try {
    return await task();
  } finally {
    clearInterval(timer);
  }
}
/**
 * Marks imports and renders that nothing is working on any more as failed,
 * so they can be tried again instead of spinning for ever.
 *
 * A job counts as abandoned only when its row has not been touched for three
 * minutes; running jobs touch theirs every half minute. Simply failing every
 * job at start-up was wrong: when a second copy of the server started (a
 * deploy, or the host adding an instance under load) it failed the renders
 * the first copy was still busy with.
 */
async function resetOrphanedJobs() {
  const db = await getDb();
  if (!db) return { videos: 0, clips: 0 };
  const stale = new Date(Date.now() - 3 * 60e3);
  const deadImport = and(eq(videos.hostedStatus, "downloading"), lt(videos.updatedAt, stale));
  const stuckVideos = await db.select({ id: videos.id }).from(videos).where(deadImport);
  if (stuckVideos.length > 0) {
    await db.update(videos).set({
      hostedStatus: "none",
      hostProgress: 0,
      hostError: "The import stopped before it finished (the server restarted). Try again."
    }).where(deadImport);
  }
  const deadRender = and(eq(clips.status, "rendering"), lt(clips.updatedAt, stale));
  const stuckClips = await db.select({ id: clips.id }).from(clips).where(deadRender);
  if (stuckClips.length > 0) {
    await db.update(clips).set({
      status: "error",
      errorMessage: "Rendering stopped before it finished (the server restarted). Try again."
    }).where(deadRender);
  }
  return { videos: stuckVideos.length, clips: stuckClips.length };
}
async function createClip(data) {
  const db = await getDb();
  if (!db) throw new Error("DB not available");
  const result = await db.insert(clips).values(data).returning({ id: clips.id });
  return result[0]?.id;
}
async function getClipsByUser(userId) {
  const db = await getDb();
  if (!db) return [];
  return db.select().from(clips).where(eq(clips.userId, userId)).orderBy(desc(clips.createdAt));
}
async function getClipsByVideo(videoId, userId) {
  const db = await getDb();
  if (!db) return [];
  return db.select().from(clips).where(and(eq(clips.videoId, videoId), eq(clips.userId, userId))).orderBy(desc(clips.createdAt));
}
async function updateClip(id, data) {
  const db = await getDb();
  if (!db) return;
  await db.update(clips).set({ ...data, updatedAt: new Date() }).where(eq(clips.id, id));
}
async function getSubtitleByClip(clipId) {
  const db = await getDb();
  if (!db) return void 0;
  const result = await db.select().from(subtitles).where(eq(subtitles.clipId, clipId)).limit(1);
  return result.length > 0 ? result[0] : void 0;
}
async function upsertSubtitle(data) {
  const db = await getDb();
  if (!db) throw new Error("DB not available");
  const existing = await getSubtitleByClip(data.clipId);
  if (existing) {
    await db.update(subtitles).set(data).where(eq(subtitles.clipId, data.clipId));
    return existing.id;
  } else {
    const result = await db.insert(subtitles).values(data).returning({ id: subtitles.id });
    return result[0]?.id;
  }
}
async function getClipById(id, userId) {
  const db = await getDb();
  if (!db) return void 0;
  const result = await db.select().from(clips).where(and(eq(clips.id, id), eq(clips.userId, userId))).limit(1);
  return result.length > 0 ? result[0] : void 0;
}
async function deleteClip(id) {
  const db = await getDb();
  if (!db) return;
  await db.delete(subtitles).where(eq(subtitles.clipId, id));
  await db.delete(clips).where(eq(clips.id, id));
}
async function recordSttUsage(videoId, audioSeconds) {
  const db = await getDb();
  if (!db) return;
  await db.update(videos).set({
    sttCalls: sql`${videos.sttCalls} + 1`,
    sttSeconds: sql`${videos.sttSeconds} + ${Math.max(0, audioSeconds)}`
  }).where(eq(videos.id, videoId));
}

// server/_core/cookies.ts
function isSecureRequest(req) {
  if (req.protocol === "https") return true;
  const forwardedProto = req.headers["x-forwarded-proto"];
  if (!forwardedProto) return false;
  const protoList = Array.isArray(forwardedProto) ? forwardedProto : forwardedProto.split(",");
  return protoList.some((proto) => proto.trim().toLowerCase() === "https");
}
function getSessionCookieOptions(req) {
  const secure = isSecureRequest(req);
  return {
    httpOnly: true,
    path: "/",
    sameSite: secure ? "none" : "lax",
    secure
  };
}

// shared/_core/errors.ts
var HttpError = class extends Error {
  constructor(statusCode, message) {
    super(message);
    this.statusCode = statusCode;
    this.name = "HttpError";
  }
};
var ForbiddenError = (msg) => new HttpError(403, msg);

// server/_core/sdk.ts
import axios from "axios";
import { parse as parseCookieHeader } from "cookie";
import { SignJWT, jwtVerify } from "jose";
var isNonEmptyString = (value) => typeof value === "string" && value.length > 0;
var EXCHANGE_TOKEN_PATH = `/webdev.v1.WebDevAuthPublicService/ExchangeToken`;
var GET_USER_INFO_PATH = `/webdev.v1.WebDevAuthPublicService/GetUserInfo`;
var GET_USER_INFO_WITH_JWT_PATH = `/webdev.v1.WebDevAuthPublicService/GetUserInfoWithJwt`;
var OAuthService = class {
  constructor(client) {
    this.client = client;
    /* Sign-in through Supabase does not use this server: say nothing then. */
    const supabaseSignIn = Boolean(process.env.CLIP_MAKER_AUTH_SUPABASE_URL?.trim());
    if (ENV.oAuthServerUrl) console.log("[OAuth] Initialized with baseURL:", ENV.oAuthServerUrl);
    else if (!supabaseSignIn) {
      console.error(
        "[OAuth] ERROR: OAUTH_SERVER_URL is not configured! Set OAUTH_SERVER_URL environment variable."
      );
    }
  }
  decodeState(state) {
    return decodeOAuthState(state).redirectUri;
  }
  async getTokenByCode(code, state) {
    const payload = {
      clientId: ENV.appId,
      grantType: "authorization_code",
      code,
      redirectUri: this.decodeState(state)
    };
    const { data } = await this.client.post(
      EXCHANGE_TOKEN_PATH,
      payload
    );
    return data;
  }
  async getUserInfoByToken(token) {
    const { data } = await this.client.post(
      GET_USER_INFO_PATH,
      {
        accessToken: token.accessToken
      }
    );
    return data;
  }
};
var createOAuthHttpClient = () => axios.create({
  baseURL: ENV.oAuthServerUrl,
  timeout: AXIOS_TIMEOUT_MS
});
var SDKServer = class {
  client;
  oauthService;
  constructor(client = createOAuthHttpClient()) {
    this.client = client;
    this.oauthService = new OAuthService(this.client);
  }
  deriveLoginMethod(platforms, fallback) {
    if (fallback && fallback.length > 0) return fallback;
    if (!Array.isArray(platforms) || platforms.length === 0) return null;
    const set = new Set(
      platforms.filter((p) => typeof p === "string")
    );
    if (set.has("REGISTERED_PLATFORM_EMAIL")) return "email";
    if (set.has("REGISTERED_PLATFORM_GOOGLE")) return "google";
    if (set.has("REGISTERED_PLATFORM_APPLE")) return "apple";
    if (set.has("REGISTERED_PLATFORM_MICROSOFT") || set.has("REGISTERED_PLATFORM_AZURE"))
      return "microsoft";
    if (set.has("REGISTERED_PLATFORM_GITHUB")) return "github";
    const first = Array.from(set)[0];
    return first ? first.toLowerCase() : null;
  }
  /**
   * Exchange OAuth authorization code for access token
   * @example
   * const tokenResponse = await sdk.exchangeCodeForToken(code, state);
   */
  async exchangeCodeForToken(code, state) {
    return this.oauthService.getTokenByCode(code, state);
  }
  /**
   * Get user information using access token
   * @example
   * const userInfo = await sdk.getUserInfo(tokenResponse.accessToken);
   */
  async getUserInfo(accessToken) {
    const data = await this.oauthService.getUserInfoByToken({
      accessToken
    });
    const loginMethod = this.deriveLoginMethod(
      data?.platforms,
      data?.platform ?? data.platform ?? null
    );
    return {
      ...data,
      platform: loginMethod,
      loginMethod
    };
  }
  parseCookies(cookieHeader) {
    if (!cookieHeader) {
      return /* @__PURE__ */ new Map();
    }
    const parsed = parseCookieHeader(cookieHeader);
    return new Map(Object.entries(parsed));
  }
  getSessionSecret() {
    const secret = ENV.cookieSecret;
    return new TextEncoder().encode(secret);
  }
  /**
   * Create a session token for a Manus user openId
   * @example
   * const sessionToken = await sdk.createSessionToken(userInfo.openId);
   */
  async createSessionToken(openId, options = {}) {
    return this.signSession(
      {
        openId,
        appId: ENV.appId,
        name: options.name || ""
      },
      options
    );
  }
  async signSession(payload, options = {}) {
    const issuedAt = Date.now();
    const expiresInMs = options.expiresInMs ?? ONE_YEAR_MS;
    const expirationSeconds = Math.floor((issuedAt + expiresInMs) / 1e3);
    const secretKey = this.getSessionSecret();
    return new SignJWT({
      openId: payload.openId,
      appId: payload.appId,
      name: payload.name
    }).setProtectedHeader({ alg: "HS256", typ: "JWT" }).setExpirationTime(expirationSeconds).sign(secretKey);
  }
  async verifySession(cookieValue) {
    if (!cookieValue) {
      console.warn("[Auth] Missing session cookie");
      return null;
    }
    try {
      const secretKey = this.getSessionSecret();
      const { payload } = await jwtVerify(cookieValue, secretKey, {
        algorithms: ["HS256"]
      });
      const { openId, appId, name } = payload;
      if (!isNonEmptyString(openId) || !isNonEmptyString(appId) || !isNonEmptyString(name)) {
        console.warn("[Auth] Session payload missing required fields");
        return null;
      }
      return {
        openId,
        appId,
        name
      };
    } catch (error) {
      console.warn("[Auth] Session verification failed", String(error));
      return null;
    }
  }
  async getUserInfoWithJwt(jwtToken) {
    const payload = {
      jwtToken,
      projectId: ENV.appId
    };
    const { data } = await this.client.post(
      GET_USER_INFO_WITH_JWT_PATH,
      payload
    );
    const loginMethod = this.deriveLoginMethod(
      data?.platforms,
      data?.platform ?? data.platform ?? null
    );
    return {
      ...data,
      platform: loginMethod,
      loginMethod
    };
  }
  async authenticateRequest(req) {
    const cookies = this.parseCookies(req.headers.cookie);
    let sessionToken = cookies.get(COOKIE_NAME);
    if (!sessionToken) {
      const authHeader = req.headers.authorization;
      if (typeof authHeader === "string" && authHeader.startsWith("Bearer ")) {
        sessionToken = authHeader.slice(7);
      }
    }
    const session = await this.verifySession(sessionToken);
    if (!session) {
      throw ForbiddenError("Invalid session cookie");
    }
    if (session.openId.startsWith(CRON_OPEN_ID_PREFIX)) {
      const userInfo = await this.getUserInfoWithJwt(sessionToken ?? "");
      const taskUid = userInfo.taskUid ?? null;
      if (!taskUid) {
        throw ForbiddenError("Cron session missing task_uid");
      }
      return buildCronUser(userInfo);
    }
    const sessionUserId = session.openId;
    const signedInAt = /* @__PURE__ */ new Date();
    let user = await getUserByOpenId(sessionUserId);
    if (!user) {
      try {
        const userInfo = await this.getUserInfoWithJwt(sessionToken ?? "");
        await upsertUser({
          openId: userInfo.openId,
          name: userInfo.name || null,
          email: userInfo.email ?? null,
          loginMethod: userInfo.loginMethod ?? userInfo.platform ?? null,
          lastSignedIn: signedInAt
        });
        user = await getUserByOpenId(userInfo.openId);
      } catch (error) {
        console.error("[Auth] Failed to sync user from OAuth:", error);
        throw ForbiddenError("Failed to sync user info");
      }
    }
    if (!user) {
      throw ForbiddenError("User not found");
    }
    await upsertUser({
      openId: user.openId,
      lastSignedIn: signedInAt
    });
    return user;
  }
};
var CRON_OPEN_ID_PREFIX = "cron_";
function buildCronUser(userInfo) {
  const now = /* @__PURE__ */ new Date();
  return {
    id: -1,
    openId: userInfo.openId,
    name: userInfo.name || "Manus Scheduled Task",
    email: null,
    loginMethod: null,
    role: "user",
    createdAt: now,
    updatedAt: now,
    lastSignedIn: now,
    taskUid: userInfo.taskUid ?? void 0,
    isCron: true
  };
}
var sdk = new SDKServer();

// server/_core/oauth.ts
function getQueryParam(req, key) {
  const value = req.query[key];
  return typeof value === "string" ? value : void 0;
}
function registerOAuthRoutes(app) {
  app.get("/api/oauth/callback", async (req, res) => {
    if (supabaseAuth) return res.redirect(303, "/login");
    const code = getQueryParam(req, "code");
    const state = getQueryParam(req, "state");
    if (!code || !state) {
      res.status(400).json({ error: "code and state are required" });
      return;
    }
    const { nonce } = decodeOAuthState(state);
    const expectedNonce = parseCookieHeader2(req.headers.cookie ?? "")[OAUTH_STATE_COOKIE];
    if (!nonce || nonce !== expectedNonce) {
      res.status(403).json({ error: "invalid oauth state" });
      return;
    }
    res.clearCookie(OAUTH_STATE_COOKIE, { path: "/", secure: true, sameSite: "none" });
    try {
      const tokenResponse = await sdk.exchangeCodeForToken(code, state);
      const userInfo = await sdk.getUserInfo(tokenResponse.accessToken);
      if (!userInfo.openId) {
        res.status(400).json({ error: "openId missing from user info" });
        return;
      }
      await upsertUser({
        openId: userInfo.openId,
        name: userInfo.name || null,
        email: userInfo.email ?? null,
        loginMethod: userInfo.loginMethod ?? userInfo.platform ?? null,
        lastSignedIn: /* @__PURE__ */ new Date()
      });
      const sessionToken = await sdk.createSessionToken(userInfo.openId, {
        name: userInfo.name || "",
        expiresInMs: ONE_YEAR_MS
      });
      const cookieOptions = getSessionCookieOptions(req);
      res.cookie(COOKIE_NAME, sessionToken, { ...cookieOptions, maxAge: ONE_YEAR_MS });
      res.redirect(302, "/");
    } catch (error) {
      console.error("[OAuth] Callback failed", error);
      res.status(500).json({ error: "OAuth callback failed" });
    }
  });
}

// server/_core/storageProxy.ts
function registerStorageProxy(app) {
  app.get("/manus-storage/*", async (req, res) => {
    const key = req.params[0];
    if (!key) {
      res.status(400).send("Missing storage key");
      return;
    }
    if (!ENV.forgeApiUrl || !ENV.forgeApiKey) {
      res.status(500).send("Storage proxy not configured");
      return;
    }
    try {
      const forgeUrl = new URL(
        "v1/storage/presign/get",
        ENV.forgeApiUrl.replace(/\/+$/, "") + "/"
      );
      forgeUrl.searchParams.set("path", key);
      const forgeResp = await fetch(forgeUrl, {
        headers: { Authorization: `Bearer ${ENV.forgeApiKey}` }
      });
      if (!forgeResp.ok) {
        const body = await forgeResp.text().catch(() => "");
        console.error(`[StorageProxy] forge error: ${forgeResp.status} ${body}`);
        res.status(502).send("Storage backend error");
        return;
      }
      const { url } = await forgeResp.json();
      if (!url) {
        res.status(502).send("Empty signed URL from backend");
        return;
      }
      res.set("Cache-Control", "no-store");
      res.redirect(307, url);
    } catch (err) {
      console.error("[StorageProxy] failed:", err);
      res.status(502).send("Storage proxy error");
    }
  });
}

// server/_core/mediaRoutes.ts
import { createReadStream, promises as fs2 } from "fs";

// server/media.ts
import { promises as fs } from "fs";
import path from "path";
import crypto from "crypto";
var DATA_DIR = path.resolve(process.env.CLIP_MAKER_DATA_DIR || ".data");
var VIDEOS_DIR = path.join(DATA_DIR, "videos");
var CLIPS_DIR = path.join(DATA_DIR, "clips");
var RENDER_TMP_DIR = path.join(DATA_DIR, "render");
var FONTS_DIR = path.resolve(process.cwd(), "assets", "fonts");
var MEDIA_URL_PREFIX = "/api/media";
var MEDIA_NAME = {
  video: /^video-\d+-(?:[a-f0-9]{10}|[a-f0-9]{32})\.mp4$/,
  clip: /^clip-\d+-[a-f0-9]{10}\.mp4$/
};
function dirFor(kind) {
  return kind === "video" ? VIDEOS_DIR : CLIPS_DIR;
}
function urlFor(kind, fileName) {
  return `${MEDIA_URL_PREFIX}/${kind}/${fileName}`;
}
function shortHash(...parts) {
  return crypto.createHash("sha1").update(parts.join("|")).digest("hex").slice(0, 10);
}
function videoFileName(videoId, sourceUrl) {
  return `video-${videoId}-${shortHash(sourceUrl)}.mp4`;
}
function clipFileName(clipId, sourceKey, start, end, zoom, offsetX, offsetY, barColor = "black") {
  return `clip-${clipId}-${shortHash(sourceKey, start, end, zoom, offsetX, offsetY, barColor)}.mp4`;
}
async function ensureDirs() {
  await fs.mkdir(VIDEOS_DIR, { recursive: true });
  await fs.mkdir(CLIPS_DIR, { recursive: true });
  await fs.mkdir(RENDER_TMP_DIR, { recursive: true });
}
function filterRelativePath(from, target) {
  return path.relative(from, target).split(path.sep).join("/");
}
function resolveMediaPath(kind, name) {
  if (!MEDIA_NAME[kind].test(name)) return null;
  const dir = dirFor(kind);
  const full = path.join(dir, name);
  if (path.relative(dir, full).startsWith("..")) return null;
  return full;
}
function localPathFromUrl(url) {
  if (!url) return null;
  const match = /^\/api\/media\/(video|clip)\/([^/?#]+)$/.exec(url);
  if (!match) return null;
  return resolveMediaPath(match[1], match[2]);
}
/** The kind and file name of one of our media URLs, or null. */
function mediaRef(url) {
  const match = /^\/api\/media\/(video|clip)\/([^/?#]+)$/.exec(url ?? "");
  return match && MEDIA_NAME[match[1]].test(match[2]) ? { kind: match[1], name: match[2] } : null;
}
/**
 * The local path of one of our media files, fetched back from the storage
 * bucket first when this instance does not have it (after a restart, or when
 * another instance made it). Null when it is in neither place.
 */
async function ensureLocalMedia(url) {
  const ref = mediaRef(url);
  const filePath = ref ? resolveMediaPath(ref.kind, ref.name) : null;
  if (!filePath) return null;
  if (await fs.stat(filePath).then((s) => s.size > 0, () => false)) return filePath;
  await ensureDirs();
  return await fetchToFile(ref.kind, ref.name, filePath) ? filePath : null;
}
/**
 * Copies a finished file into the storage bucket (when one is configured) so
 * every instance can serve and use it. Never throws.
 */
async function storeMedia(url, metadata = {}) {
  const ref = mediaRef(url);
  const filePath = ref ? resolveMediaPath(ref.kind, ref.name) : null;
  if (!filePath || !storageEnabled()) return false;
  if (await storedInfo(ref.kind, ref.name)) return true;
  const stored = await storeFile(ref.kind, ref.name, filePath, metadata);
  if (stored) console.log(`[Storage] Stored ${ref.kind} ${ref.name}.`);
  return stored;
}

// server/_core/mediaRoutes.ts
var KINDS = /* @__PURE__ */ new Set(["video", "clip"]);
const previewDurations = new Map();
async function previewDuration(filePath, stat) {
  const version = `${stat.ino}:${stat.mtimeMs}:${stat.size}`;
  const cached = previewDurations.get(filePath);
  if (cached?.version === version) return cached.duration;
  const duration = probeMedia(filePath).then(info => info.duration).catch(() => null);
  if (previewDurations.size >= 128) previewDurations.delete(previewDurations.keys().next().value);
  previewDurations.set(filePath, { version, duration });
  return duration;
}
function registerMediaRoutes(app) {
  app.get("/api/media/:kind/:name", async (req, res) => {
    const kind = req.params.kind;
    if (!KINDS.has(kind)) {
      res.status(404).json({ error: "Unknown media kind" });
      return;
    }
    const filePath = resolveMediaPath(kind, req.params.name);
    if (!filePath) {
      res.status(400).json({ error: "Invalid media file name" });
      return;
    }
    const user = await sdk.authenticateRequest(req).catch(() => null);
    if (!user) return res.status(401).json({ error: "Sign in to access this media." });
    const db = await getDb();
    if (!db) return res.status(503).json({ error: "Media storage is unavailable." });
    const mediaUrl = urlFor(kind, req.params.name);
    const table = kind === "video" ? videos : clips;
    const urlColumn = kind === "video" ? videos.hostedUrl : clips.downloadUrl;
    try {
      const [owned] = await db.select({ id: table.id }).from(table)
        .where(and(eq(table.userId, user.id), eq(urlColumn, mediaUrl))).limit(1);
      let allowed = !!owned;
      /* Every file imported for a video is named after that video's id: a
       * whole import and each clip's part alike (videoFileName). The row only
       * remembers the file opened last, so a clip's part fetched in the
       * background was refused here and its preview never played. Such a file
       * is served to the owner of the video it belongs to. */
      if (!allowed && kind === "video") {
        /* Imports only (a 10-character hash). An uploaded file is named after
         * its user, not a video, and its row always points at it. */
        const id = Number(/^video-(\d+)-[a-f0-9]{10}\.mp4$/.exec(req.params.name)?.[1]);
        if (Number.isSafeInteger(id)) {
          const [mine] = await db.select({ id: videos.id }).from(videos)
            .where(and(eq(videos.id, id), eq(videos.userId, user.id))).limit(1);
          allowed = !!mine;
        }
      }
      if (!allowed) return res.status(404).json({ error: "Media not found." });
    } catch (error) {
      console.error("[Media] Could not verify file ownership:", error);
      return res.status(503).json({ error: "Media storage is unavailable." });
    }
    const download = req.query.download === "1";
    /* "?check=1" answers where the file can be fetched from and how big it
     * is, so the browser can download a large file in pieces (see below). */
    const checking = req.query.check === "1";
    /* With a storage bucket, the browser fetches the file from there through
     * a signed link: that works on any instance, after a restart, and for
     * files over the host's 32 MiB limit on one response. */
    const inlinePreview = req.query.preview === "1" && !download && !checking;
    if (storageEnabled()) {
      let stored = await storedInfo(kind, req.params.name);
      if (!stored && kind === "clip" && await fs2.stat(filePath).then(s => s.size > 0, () => false)) {
        if (await storeMedia(mediaUrl)) stored = await storedInfo(kind, req.params.name);
      }
      if (inlinePreview && stored?.size) {
        const range = mediaByteRange(req.headers.range, stored.size);
        if (range === false) return res.status(416).set("Content-Range", `bytes */${stored.size}`).end();
        const controller = new AbortController();
        const abort = () => controller.abort();
        res.once("close", abort);
        try {
          const body = await streamStoredMedia(kind, req.params.name, {
            range: range ? `bytes=${range.start}-${range.end}` : undefined,
            signal: controller.signal,
          });
          writeMediaHeaders(res, stored.size, range);
          await nodePipeline(body, res);
          return;
        } catch (error) {
          if (res.headersSent || res.destroyed) return;
          console.warn("[Media] Preview storage read failed:", error?.name);
          // A recent import may still be on this instance's disk.
        } finally {
          res.removeListener("close", abort);
        }
      }
      const link = stored && !inlinePreview ? await signedLink(kind, req.params.name).catch(() => null) : null;
      if (link) {
        res.setHeader("Cache-Control", "private, no-store, max-age=0");
        if (checking) return res.json({ size: stored.size, url: link });
        return res.redirect(302, link);
      }
    }
    let stat;
    try {
      stat = await fs2.stat(filePath);
    } catch {
      res.status(404).json({ error: "Media not available yet" });
      return;
    }
    const total = stat.size;
    if (checking) {
      res.setHeader("Cache-Control", "private, no-store, max-age=0");
      return res.json({ size: total });
    }
    const range = mediaByteRange(req.headers.range, total);
    if (range === false) return res.status(416).set("Content-Range", `bytes */${total}`).end();
    writeMediaHeaders(res, total, range);
    if (download) {
      res.setHeader("Content-Disposition", `attachment; filename="${req.params.name}"`);
    }
    await nodePipeline(createReadStream(filePath, range ?? undefined), res).catch(() => {});
  });
}
const MEDIA_PIECE = 8 * 1024 * 1024;

function mediaByteRange(header, total) {
  if (!header) return null;
  const match = /^bytes=(\d*)-(\d*)$/.exec(header);
  if (!match || (!match[1] && !match[2])) return false;
  const [, startRaw, endRaw] = match;
  const start = startRaw ? Number(startRaw) : Math.max(0, total - Number(endRaw));
  const end = startRaw && endRaw ? Number(endRaw) : total - 1;
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start > end || start >= total) return false;
  // Cap each range to stay below the host's per-response size limit.
  return { start, end: Math.min(end, total - 1, start + MEDIA_PIECE - 1) };
}

function writeMediaHeaders(res, total, range) {
  res.set({
    "Content-Type": "video/mp4",
    "Accept-Ranges": "bytes",
    "Cache-Control": "private, no-store, max-age=0",
    "X-Content-Type-Options": "nosniff",
  });
  if (range) {
    res.status(206).set({
      "Content-Range": `bytes ${range.start}-${range.end}/${total}`,
      "Content-Length": String(range.end - range.start + 1),
    });
  } else if (total <= MEDIA_PIECE) {
    res.set("Content-Length", String(total));
  }
}

// server/routers/extract.ts
import { z } from "zod";

// server/_core/trpc.ts
import { initTRPC, TRPCError } from "@trpc/server";
import superjson from "superjson";
var t = initTRPC.context().create({
  transformer: superjson
});
var router = t.router;
var publicProcedure = t.procedure;
var requireUser = t.middleware(async (opts) => {
  const { ctx, next } = opts;
  if (!ctx.user) {
    throw new TRPCError({ code: "UNAUTHORIZED", message: UNAUTHED_ERR_MSG });
  }
  return next({
    ctx: {
      ...ctx,
      user: ctx.user
    }
  });
});
var protectedProcedure = t.procedure.use(requireUser);
var adminProcedure = t.procedure.use(
  t.middleware(async (opts) => {
    const { ctx, next } = opts;
    if (!ctx.user || ctx.user.role !== "admin") {
      throw new TRPCError({ code: "FORBIDDEN", message: NOT_ADMIN_ERR_MSG });
    }
    return next({
      ctx: {
        ...ctx,
        user: ctx.user
      }
    });
  })
);

// server/routers/extract.ts
import { TRPCError as TRPCError2 } from "@trpc/server";
import { existsSync, promises as fs4 } from "fs";
import path3 from "path";
import os2 from "os";

// server/binaries.ts
import { exec, execFile } from "child_process";
import { isDeepStrictEqual, promisify } from "node:util";
import { promises as fs3 } from "fs";
import path2 from "path";
import os from "os";
var execAsync = promisify(exec);
async function globWingetBin(exeName) {
  if (process.platform !== "win32") return [];
  const root = path2.join(os.homedir(), "AppData", "Local", "Microsoft", "WinGet", "Packages");
  const found = [];
  try {
    for (const pkg of await fs3.readdir(root)) {
      const pkgDir = path2.join(root, pkg);
      found.push(path2.join(pkgDir, "bin", exeName));
      try {
        for (const sub of await fs3.readdir(pkgDir)) {
          found.push(path2.join(pkgDir, sub, "bin", exeName));
        }
      } catch {
      }
    }
  } catch {
  }
  return found;
}
async function resolveBinary(name) {
  const isWin = process.platform === "win32";
  const exeName = isWin ? `${name}.exe` : name;
  try {
    const { stdout } = await execAsync(
      isWin ? `where ${name}` : `which ${name}`,
      { timeout: 5e3 }
    );
    const first = stdout.split(/\r?\n/).map((l) => l.trim()).find(Boolean);
    if (first && path2.isAbsolute(first)) {
      try {
        await fs3.access(first);
        return first;
      } catch {
      }
    }
  } catch {
  }
  const home = os.homedir();
  const candidates = [
    // pip installs
    ...["313", "312", "311", "310", "39"].flatMap((v) => [
      path2.join(home, "AppData", "Local", "Programs", "Python", `Python${v}`, "Scripts", exeName),
      path2.join(home, "AppData", "Roaming", "Python", `Python${v}`, "Scripts", exeName)
    ]),
    path2.join(home, "scoop", "shims", exeName),
    path2.join("C:", "ProgramData", "chocolatey", "bin", exeName),
    path2.join("C:", "ffmpeg", "bin", exeName),
    path2.join("C:", name, "bin", exeName),
    ...await globWingetBin(exeName),
    `/usr/local/bin/${name}`,
    `/usr/bin/${name}`,
    `/opt/homebrew/bin/${name}`
  ];
  for (const candidate of candidates) {
    try {
      await fs3.access(candidate);
      return candidate;
    } catch {
    }
  }
  return null;
}
var ytDlpPath;
var ffmpegPath;
async function findYtDlp() {
  if (ytDlpPath === void 0) ytDlpPath = await resolveBinary("yt-dlp");
  return ytDlpPath;
}
async function findFfmpeg() {
  if (ffmpegPath === void 0) ffmpegPath = await resolveBinary("ffmpeg");
  return ffmpegPath;
}
var YT_DLP_MISSING = "yt-dlp is not installed on the server. Install it with `pip install -U yt-dlp` and restart the dev server.";
var localBgutilNode = path3.join(os2.homedir(), "local", "node22", "bin", "node");
var localBgutilScript = path3.join(os2.homedir(), "local", "bgutil-server", "build", "generate_once.js");
var BGUTIL_NODE = process.env.BGUTIL_NODE || (existsSync(localBgutilNode) ? localBgutilNode : process.execPath);
var BGUTIL_POT_SCRIPT = process.env.BGUTIL_POT_SCRIPT || (existsSync(localBgutilScript) ? localBgutilScript : null);
var YT_RUNTIME_ARGS = ["--js-runtimes", `node:${BGUTIL_NODE}`];
var YT_CLIENT_ARGS = [...YT_RUNTIME_ARGS];
// mweb requires a PO Token provider for its formats to be usable.
if (BGUTIL_POT_SCRIPT) {
  YT_CLIENT_ARGS.push(
    "--extractor-args", `youtubepot-bgutilscript:script_path=${BGUTIL_POT_SCRIPT}`,
    "--extractor-args", "youtube:player_client=mweb"
  );
}
/* Public fallback clients used only after the default compatible source gets a
 * 403. They do not require a user cookie and are kept bounded to one retry. */
var YT_PUBLIC_FALLBACK_CLIENT_ARGS = [
  "--impersonate",
  "chrome",
  "--extractor-args",
  "youtube:player_client=web_embedded,web,tv"
];
/*
 * Cloud containers have no browser profile. Never try to read a local Chrome,
 * Brave, or Firefox cookie database. Private/restricted sources can optionally
 * use an explicitly mounted Netscape cookie file via YTDLP_COOKIE_FILE.
 */
var YTDLP_COOKIE_FILE = (process.env.YTDLP_COOKIE_FILE ?? process.env.YT_DLP_COOKIE_FILE ?? "").trim();
var YTDLP_COOKIE_ARGS = YTDLP_COOKIE_FILE ? ["--cookies", YTDLP_COOKIE_FILE] : [];
/* A word's speaker label ("S1", "S2", ...), set when WhisperX told the
 * voices apart (scripts/whisperx_refine.py). */
function speakerOf(word) {
  return typeof word?.speaker === "string" && /^S\d{1,2}$/.test(word.speaker) ? { speaker: word.speaker } : {};
}
var WHISPER_PYTHON = process.env.WHISPER_PYTHON ?? "python3";
var WHISPER_SCRIPT = process.env.WHISPER_SCRIPT ?? path3.join(process.cwd(), "scripts", "whisper_words.py");
var WHISPER_MODEL = process.env.WHISPER_MODEL ?? "base";
var whisperQueue = Promise.resolve();
function whisperThreads() {
  const set = Number(process.env.CLIP_MAKER_CPUS);
  const cpus = Math.min(os2.availableParallelism?.() ?? os2.cpus().length, set > 0 ? set : process.env.K_SERVICE ? 4 : 8);
  return Math.max(1, Math.floor(cpus) - 1);
}
async function localWhisperWords(audioPath, language = "auto", signal, onProgress = () => {}) {
  onProgress({ stage: "queued", progress: 0 });
  const run = async () => {
    signal?.throwIfAborted();
    onProgress({ stage: "transcribing", progress: 0 });
    console.log(`[Whisper] Starting self-hosted transcription, language=${language}`);
    const execution = promisify(execFile)(
      WHISPER_PYTHON, [WHISPER_SCRIPT, audioPath, language, WHISPER_MODEL],
      /* A source import passes `signal` and has its own watchdog (no
       * progress for 10 minutes, or the allowance for its length in all,
       * see importBudgetMs), so a long video is not cut off while it is
       * still moving: the limit here is only a last resort. Calls without
       * one keep the fixed limit, since Whisper runs one job at a time. */
      { timeout: signal ? 24 * 3_600_000 : 20 * 60_000, maxBuffer: 64 * 1024 * 1024, signal, killSignal: "SIGKILL",
        env: {
          ...process.env, CLIP_MAKER_WHISPER_PROGRESS: "1",
          /* One vCPU stays free for answering requests. With 8 threads on 4
           * vCPUs the host found no capacity and refused pages with 429.
           * Cloud Run shows the script 8 CPUs whatever the limit, so the
           * limit comes from CLIP_MAKER_CPUS (default 4 there). */
          WHISPER_THREADS: process.env.WHISPER_THREADS || String(whisperThreads()),
          CLIP_MAKER_HOSTED_TEXT: ""
        } }
    );
    let pending = "";
    execution.child.stderr.on("data", chunk => {
      pending += chunk.toString();
      const lines = pending.split(/\r?\n/);
      pending = lines.pop().slice(-2000);
      for (const line of lines) {
        const match = /^clip-maker-progress:([0-9.]+)$/.exec(line);
        if (match) onProgress({ stage: "transcribing", progress: Math.min(1, Number(match[1])) });
        else if (line.startsWith("whisper:") || line.includes("retrying with")) console.log(`[Whisper] ${line}`);
      }
    });
    return execution;
  };
  const transcription = whisperQueue.then(run);
  whisperQueue = transcription.then(() => {}, () => {});
  const { stdout } = await transcription;
  const parsed = JSON.parse(stdout);
  const words = (Array.isArray(parsed.words) ? parsed.words : []).filter(
    (w) => w && typeof w.word === "string" && w.word.trim() && Number.isFinite(w.start) && Number.isFinite(w.end) && w.end > w.start
  ).map((w) => ({ word: w.word.trim(), start: w.start, end: w.end, ...speakerOf(w) }));
  console.log(`[Whisper] Finished self-hosted transcription (${parsed.model ?? WHISPER_MODEL}), ${words.length} timed words`);
  return { text: typeof parsed.text === "string" ? parsed.text.trim() : "", words, language: parsed.language };
}
async function transcribeWords(audioPath, language = "auto", signal, onProgress, { keywords = [], workerTranscription } = {}) {
  signal?.throwIfAborted();
  if (speechProvider(language) !== "groq") return localWhisperWords(audioPath, language, signal, onProgress);
  const progress = fraction => onProgress?.({ stage: "transcribing", progress: fraction });
  progress(0);
  let hosted;
  try {
    hosted = await groqWords({
      audioPath, language, ffmpeg: await findFfmpeg(), workDirectory: systemTmpdir(),
      signal, keywords, onProgress: progress,
    });
  } catch (error) {
    signal?.throwIfAborted();
    console.warn("[STT] Groq transcription failed:", error.status ?? error.name);
    throw error instanceof GroqTranscriptionError ? error : new GroqTranscriptionError();
  }
  if (hosted.localLanguage) {
    signal?.throwIfAborted();
    const transcript = await workerTranscription?.(hosted.localLanguage);
    return transcript ?? localWhisperWords(audioPath, hosted.localLanguage, signal, onProgress);
  }
  return hosted;
}
var FFMPEG_MISSING = "ffmpeg is not installed on the server. Install it with `winget install Gyan.FFmpeg` (or your package manager) and restart the dev server.";
function q(value) {
  return value.includes(" ") ? `"${value}"` : value;
}

// server/transcript.ts
function parseVttTimestamp(value) {
  const m = /^(?:(\d+):)?(\d{1,2}):(\d{2})(?:[.,](\d{1,3}))?$/.exec(value.trim());
  if (!m) return null;
  const [, h, mm, ss, ms] = m;
  return (h ? Number(h) * 3600 : 0) + Number(mm) * 60 + Number(ss) + (ms ? Number(ms.padEnd(3, "0")) / 1e3 : 0);
}
function cleanCaptionText(raw) {
  return raw.replace(/<[^>]*>/g, " ").replace(/\[[^\]]*\]/g, " ").replace(/\([^)]*\)/g, " ").replace(/>>+/g, " ").replace(/(^|\s)-{1,2}(\s|$)/g, " ").replace(/[\u266A\u266B\u266C\u2669\u25AA\u25CF]/g, " ").replace(/\*{2,}/g, " ").replace(/&nbsp;/gi, " ").replace(/&amp;/gi, "&").replace(/&lt;/gi, "<").replace(/&gt;/gi, ">").replace(/&#39;|&apos;/gi, "'").replace(/&quot;/gi, '"').replace(/\s+([,.!?;:])/g, "$1").replace(/\s+/g, " ").trim();
}
function splitWords(text2) {
  return cleanCaptionText(text2).split(/\s+/).filter((w) => w && !/^>>+$/.test(w));
}
function parseInlineWordTimings(body, cueStart, cueEnd) {
  const tagRe = /<(\d{1,2}:\d{2}:\d{2}[.,]\d{1,3})>/g;
  if (!tagRe.test(body)) return null;
  tagRe.lastIndex = 0;
  const chunks = [];
  let cursor = 0;
  let match;
  while ((match = tagRe.exec(body)) !== null) {
    chunks.push({ time: null, text: body.slice(cursor, match.index) });
    const t2 = parseVttTimestamp(match[1]);
    chunks.push({ time: t2, text: "" });
    cursor = match.index + match[0].length;
  }
  chunks.push({ time: null, text: body.slice(cursor) });
  const out = [];
  let currentTime = cueStart;
  for (const chunk of chunks) {
    if (chunk.time != null) {
      currentTime = chunk.time;
      continue;
    }
    for (const word of splitWords(chunk.text)) {
      out.push({ word, start: currentTime, end: currentTime });
    }
  }
  if (out.length === 0) return null;
  for (let i = 0; i < out.length; i++) {
    const nextStart = i + 1 < out.length ? out[i + 1].start : cueEnd;
    out[i].end = Math.max(out[i].start + 0.08, nextStart);
  }
  return out;
}
function parseVtt(vtt) {
  const lines = vtt.split(/\r\n|\r|\n/);
  const cues = [];
  for (let i = 0; i < lines.length; i++) {
    const arrow = lines[i].indexOf("-->");
    if (arrow === -1) continue;
    const start = parseVttTimestamp(lines[i].slice(0, arrow));
    const endPart = lines[i].slice(arrow + 3).trim().split(/\s+/)[0];
    const end = parseVttTimestamp(endPart ?? "");
    if (start == null || end == null || end <= start) continue;
    const body = [];
    for (let j = i + 1; j < lines.length && lines[j].trim() !== ""; j++) {
      if (lines[j].includes("-->")) break;
      body.push(lines[j]);
    }
    const rawBody = body.join(" ");
    const words = parseInlineWordTimings(rawBody, start, end);
    const text2 = cleanCaptionText(rawBody);
    if (!text2) continue;
    cues.push({
      start,
      end,
      text: text2,
      words: words ?? distributeWords(splitWords(rawBody), start, end)
    });
  }
  return dedupeRollingCues(cues);
}
function distributeWords(words, start, end) {
  if (words.length === 0) return [];
  const span = Math.max(0.01, end - start);
  const weights = words.map((w) => Math.max(2, w.length));
  const total = weights.reduce((a, b) => a + b, 0);
  let cursor = start;
  return words.map((word, i) => {
    const width = weights[i] / total * span;
    const wordStart = cursor;
    cursor += width;
    return { word, start: wordStart, end: Math.min(end, cursor) };
  });
}
function dedupeRollingCues(cues) {
  const out = [];
  let lastWordStart = -Infinity;
  for (const cue of cues) {
    const fresh = cue.words.filter((w) => w.start > lastWordStart + 1e-3);
    if (fresh.length === 0) continue;
    lastWordStart = fresh[fresh.length - 1].start;
    out.push({ ...cue, words: fresh, text: fresh.map((w) => w.word).join(" ") });
  }
  return out;
}
function cuesToWords(cues) {
  return cues.flatMap((c) => c.words);
}
function cuesToText(cues) {
  return cues.map((c) => c.text).join(" ").replace(/\s+/g, " ").trim();
}

// server/routers/extract.ts
async function getYtDlp() {
  const found = await findYtDlp();
  if (!found) throw new TRPCError2({ code: "PRECONDITION_FAILED", message: YT_DLP_MISSING });
  return found;
}
var getFfmpeg = findFfmpeg;
function youtubeSourceId(url) {
  const source = new URL(url);
  const host = source.hostname.toLowerCase();
  const id = host === "youtu.be"
    ? source.pathname.split("/")[1]
    : host === "youtube.com" || host.endsWith(".youtube.com")
      ? source.searchParams.get("v") || /^\/(?:embed|shorts|live|v)\/([^/]+)/.exec(source.pathname)?.[1]
      : null;
  return /^[a-zA-Z0-9_-]{11}$/.test(id ?? "") ? id : null;
}
var youtubeProxy = process.env.YTDLP_YOUTUBE_PROXY?.trim();
function youtubeNetworkArgs(url) {
  if (!youtubeProxy || !youtubeSourceId(url)) return [];
  try {
    const proxy = new URL(youtubeProxy);
    if (proxy.protocol === "http:" && proxy.hostname && proxy.pathname === "/" && !proxy.search && !proxy.hash) {
      return ["--proxy", youtubeProxy];
    }
  } catch {
  }
  throw new Error("YTDLP_YOUTUBE_PROXY must be an HTTP CONNECT proxy URL.");
}
function redactDownloadError(details) {
  return (youtubeProxy ? details.replaceAll(youtubeProxy, "[YouTube proxy]") : details)
    .replace(/(https?:\/\/)[^/\s@]+@/gi, "$1[redacted]@");
}
async function tryYouTubeTranscript(url, language, abort) {
  try {
    const videoId = youtubeSourceId(url);
    if (!videoId) return null;
    const { YoutubeTranscript } = await import("youtube-transcript");
    const timeout = AbortSignal.timeout(8000);
    const signal = abort ? AbortSignal.any([abort, timeout]) : timeout;
    const segments = await YoutubeTranscript.fetchTranscript(videoId, {
      lang: language === "auto" ? undefined : language.split("-")[0],
      fetch: (input, init) => fetch(input, { ...init, signal })
    });
    if (!segments?.length) return null;
    const words = [];
    const textParts = [];
    for (const seg of segments) {
      const text = (seg.text || "").replace(/<[^>]*>/g, "").replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&#39;/g, "'").replace(/&quot;/g, '"').trim();
      if (!text) continue;
      textParts.push(text);
      const start = (seg.offset || 0) / 1000;
      const end = start + (seg.duration || 0) / 1000;
      if (end <= start) continue;
      for (const w of distributeWords(splitWords(text), start, end)) words.push(w);
    }
    const fullText = textParts.join(" ").replace(/\s+/g, " ").trim();
    if (!fullText || !words.length) return null;
    console.log(`[Extract] youtube-transcript fetched ${segments.length} segments, ${words.length} timed words`);
    return { text: fullText, words };
  } catch (err) {
    abort?.throwIfAborted();
    console.warn(`[Extract] youtube-transcript failed: ${err instanceof Error ? err.message : String(err)}`);
    return null;
  }
}
async function getVideoInfo(url, signal) {
  const source = assertSafeUrl(url);
  const ytDlp = await getYtDlp();
  let stdout;
  try {
    ({ stdout } = await promisify(execFile)(ytDlp,
      ["--ignore-config", "--no-playlist", ...YTDLP_COOKIE_ARGS, ...YT_RUNTIME_ARGS, ...youtubeNetworkArgs(source),
        "--print-json", "--skip-download", "--no-warnings", "--", source],
      { timeout: 6e4, maxBuffer: 20 * 1024 * 1024, signal, killSignal: "SIGKILL" }
    ));
  } catch (error) {
    signal?.throwIfAborted();
    throw new Error(redactDownloadError(String(error.stderr || error.message)));
  }
  const info = JSON.parse(stdout.trim());
  /* The recording of a Kick stream is a bare playlist: yt-dlp can only call
   * it "master". It is named after the minute the stream began unless the
   * page sent the stream's own title along (transcribeSource). */
  const recording = kickRecording(source);
  return {
    title: recording ? kickRecordingName(recording.startedAt) : info.title ?? "Untitled",
    duration: info.duration ?? 0,
    uploader: recording ? "" : info.uploader ?? "Unknown",
    thumbnail: info.thumbnail ?? "",
    description: info.description ?? "",
    language: /^[a-z]{2,3}(?:-[a-z]{2})?$/i.test(info.language ?? "") ? info.language.toLowerCase() : "auto"
  };
}
async function downloadSourceAudio(url, tmpDir, language, onTranscribing, signal, seconds = 0) {
  const ytDlp = await getYtDlp();
  const ffmpeg = await getFfmpeg();
  if (!ffmpeg) throw new Error(FFMPEG_MISSING);
  const networkArgs = youtubeNetworkArgs(url);
  /* The limits below were set for an hour of sound at most. A longer video
   * gets more time in proportion: these are what an hour was given. */
  const stretch = Math.max(1, (Number.isFinite(seconds) ? seconds : 0) / 3600);
  const download = async (stem, format, clientArgs = []) => {
    await runStreaming(ytDlp, [
      "--ignore-config", "--no-playlist", "--no-warnings", "--no-progress",
      "--socket-timeout", "15", "--retries", "1", "--fragment-retries", "1", "--abort-on-unavailable-fragment",
      ...YTDLP_COOKIE_ARGS, ...YT_RUNTIME_ARGS, ...networkArgs, ...clientArgs,
      "--format", format, "--ffmpeg-location", path3.dirname(ffmpeg),
      "--output", path3.join(tmpDir, `${stem}.%(ext)s`), "--", url
    ], { timeout: 15e4 * stretch, signal });
    const mediaPath = await findWritten(tmpDir, `${stem}.`);
    if (!mediaPath) throw new Error("No source audio or video file was downloaded.");
    return mediaPath;
  };
  let mediaPath;
  try {
    /* Kick and Twitch have no stream of sound alone. "best" there is the
     * 1080p picture, gigabytes for a long stream; the smallest picture
     * carries the same sound in a twentieth of that. */
    mediaPath = await download("source-audio", workerLink(url) ? "ba/w[acodec!=none]/w" : "bestaudio/best");
  } catch (error) {
    signal?.throwIfAborted();
    if (!youtubeSourceId(url) || !/403|429|forbidden|format|SABR|sign in|download video data|fragment/i.test(error.message)) throw error;
    console.warn("[Extract] Preferred YouTube audio failed. Trying a public stream with audio and video:", error.message.slice(0, 350));
    const fallbackArgs = networkArgs.length ? YT_PUBLIC_FALLBACK_CLIENT_ARGS : ["--force-ipv4", ...YT_PUBLIC_FALLBACK_CLIENT_ARGS];
    try {
      mediaPath = await download("source-muxed", "b[height<=480]/b", fallbackArgs);
    } catch (fallbackError) {
      signal?.throwIfAborted();
      const workerAudio = path3.join(tmpDir, "worker-audio.mp3");
      const metadata = await downloadWithYouTubeWorker(youtubeSourceId(url), workerAudio, { language, onTranscribing, signal });
      if (metadata) return { audioPath: workerAudio, metadata };
      throw new Error(`${error.message}\n${fallbackError.message}`);
    }
  }

  const audioPath = path3.join(tmpDir, "source.wav");
  await promisify(execFile)(ffmpeg, [
    "-nostdin", "-hide_banner", "-loglevel", "error", "-i", mediaPath,
    "-map", "0:a:0", "-vn", "-ac", "1", "-ar", "16000", "-c:a", "pcm_s16le", "-y", audioPath
  ], { timeout: 12e4 * stretch, signal, killSignal: "SIGKILL" });
  return { audioPath };
}
var captionLanguageInput = z.string().regex(/^(?:auto|[a-z]{2,3}(?:-[a-z]{2})?)$/i).transform(value => value.toLowerCase()).default("auto");
const analysisRangeInput = z.object({
  start: z.number().nonnegative().finite(),
  end: z.number().positive().finite(),
}).refine(({ start, end }) => end > start && end - start <= MAX_ANALYSIS_RANGE_SECONDS,
  `Choose an end after the start and select up to ${MAX_ANALYSIS_RANGE_SECONDS / 60} minutes.`);

function rangeForDuration(range, duration) {
  if (!range || !(duration > 0)) return range;
  if (range.start >= duration) throw new Error("Analysis starts after the video ends.");
  return { start: range.start, end: Math.min(range.end, duration) };
}

async function openAnalysisRange(url, range) {
  const hosted = await hostVideoShared({ videoId: analysisVideoKey(url), sourceUrl: url, range,
    maxHeight: 360, sectionOnly: true, analysisOnly: true });
  const offset = Math.max(0, range.start - hosted.offset);
  if (hosted.duration > offset + range.end - range.start + 7) {
    throw new Error("The video source did not honor the selected range.");
  }
  const length = Math.min(range.end - range.start, hosted.duration - offset);
  if (!(length >= 0.5)) throw new Error("There is no playable video in the selected time range.");
  return { file: path5.join(VIDEOS_DIR, hosted.fileName), offset, length, sourceInfo: hosted.sourceInfo };
}

function cleanTimedWords(words) {
  return (Array.isArray(words) ? words : []).filter(
    (w) => w && typeof w.word === "string" && w.word.trim() && Number.isFinite(w.start) && Number.isFinite(w.end) && w.end > w.start
  ).map((w) => ({ word: w.word.trim(), start: w.start, end: w.end, ...speakerOf(w) }));
}

/** Fetch audio or timed words through the worker. Word times for a selected
 * excerpt are relative to its start. */
async function audioFromWorker(url, range, workerAudio, language, {
  signal, reportStage, reportProgress, transcribe, fullDuration, prefetch = true
}) {
  const videoId = youtubeSourceId(url);
  const link = videoId ? null : workerLink(url);
  if (!(videoId || (link && workerTakesLinks())) || !youtubeWorkerAlive()) return null;
  /* A full video of any length, as long as the length is known: the time
   * the worker is given for it grows with it. */
  if (!range && !(fullDuration > 0)) return null;
  // For Kick and Twitch, a full video is the known range from zero.
  const workerRange = range ?? (link ? { start: 0, end: fullDuration } : null);
  if (range && prefetch) {
    openAnalysisRange(url, range).catch((error) =>
      console.warn(`[AI] Background download of the selected part failed: ${String(error?.message ?? error).slice(0, 160)}`));
  }
  let stage = "downloading";
  let progress = 0;
  const name = videoId ?? new URL(link).hostname;
  try {
    const metadata = await downloadWithYouTubeWorker(videoId, workerAudio, {
      sourceUrl: link ?? undefined,
      kind: "audio", range: workerRange ? { start: workerRange.start, duration: workerRange.end - workerRange.start } : undefined,
      language, transcribe, signal,
      budgetMs: importBudgetMs(range ? range.end - range.start : fullDuration),
      onAlive: () => stage === "transcribing" ? reportProgress({ stage, progress }) : reportStage(stage),
      onTranscribing: (value) => {
        if (stage !== "transcribing") reportStage("transcribing");
        stage = "transcribing";
        if (value != null) progress = value;
        reportProgress({ stage, progress });
      },
    });
    if (!metadata) return null;
    console.log(`[Extract] The download worker sent ${metadata.transcript ? "a transcript" : "audio"} for ${name}${range ? ` (${Math.round(range.end - range.start)}s)` : ""}.`);
    return { audioPath: workerAudio, metadata, rangeOffset: range?.start };
  } catch (error) {
    signal?.throwIfAborted();
    console.warn(`[Extract] The download worker couldn’t supply the audio: ${String(error?.message ?? error).slice(0, 200)}`);
    return null;
  }
}

var sourceTranscriptionInput = z.object({
  url: z.string().url("Invalid URL"),
  language: captionLanguageInput,
  allowSpeechToText: z.boolean().default(true),
  analysisRange: analysisRangeInput.optional(),
  /* What Kick says about a stream whose recording `url` is: the recording
   * itself is a bare playlist with no title, channel or language. Used for
   * such a recording only (extract.kickStream supplies them to the page). */
  sourceTitle: z.string().max(512).optional(),
  sourceChannel: z.string().max(200).optional(),
  sourceLanguage: z.string().regex(/^[a-z]{2,3}(?:-[a-z]{2})?$/i).optional()
});
async function transcribeSource(input, reportStage = () => {}, { signal, reportMetadata = () => {}, reportProgress = () => {} } = {}) {
  const url = assertSafeUrl(input.url);
  /* A channel's page is not a video. Create swaps it for the stream's
   * recording before it gets here (extract.kickStream); a copy of the page
   * loaded before that existed has not, and other pages take videos only. */
  if (kickChannel(url)) {
    throw new TRPCError2({ code: "BAD_REQUEST", message: "That link is a Kick channel, not a video. Paste it under Create, which opens the channel’s stream (reload the page first if it was open already), or paste the link of one stream from the channel’s Videos tab." });
  }
  const recording = kickRecording(url);
  const named = recording ? {
    title: input.sourceTitle?.trim() || kickRecordingName(recording.startedAt),
    uploader: input.sourceChannel?.trim() || "",
  } : null;
  let meta = { title: "Untitled", duration: 0, uploader: "" };
  let language = input.language;
  try {
    const { title, duration, uploader, language: sourceLanguage } = await getVideoInfo(url, signal);
    meta = { title, duration, uploader };
    if (language === "auto") language = sourceLanguage;
  } catch (error) {
    signal?.throwIfAborted();
    if (error instanceof TRPCError2) throw error;
    if (/unsupported url|is not a valid url|unable to download webpage/i.test(error.message)) {
      throw new TRPCError2({ code: "BAD_REQUEST", message: "Enter a public video link that Clip Maker can open." });
    }
  }
  if (named) {
    Object.assign(meta, named);
    if (language === "auto" && input.sourceLanguage) language = input.sourceLanguage.toLowerCase();
  }

  let analysisRange;
  try {
    analysisRange = rangeForDuration(input.analysisRange, meta.duration);
  } catch (error) {
    throw new TRPCError2({ code: "BAD_REQUEST", message: error.message });
  }
  const result = (source, transcript = "", words = [], note = "") => ({
    success: true, ...meta, source, transcript, words, wordCount: words.length, note, language, analysisRange
  });
  reportMetadata(result("none"));
  reportStage("checking-captions");
  /* YouTube's automatic Arabic captions are weak and carry no usable word
   * timings. When this machine can run the large Whisper model (the same RAM
   * rule as scripts/whisper_words.py), Arabic goes straight to Whisper. */
  const whisperFirst = /^ar\b/.test(language);
  const captions = whisperFirst ? null : await tryYouTubeTranscript(url, language, signal);
  if (captions && analysisRange) {
    const words = wordsWithinRange(captions.words, analysisRange);
    if (words.length) return result("youtube", words.map(word => word.word).join(" "), words);
  } else if (captions) return result("youtube", captions.text, captions.words);
  if (!input.allowSpeechToText) {
    return result("none", "", [], "Subtitles are off for this import.");
  }

  const tmpDir = await fs4.mkdtemp(path3.join(os2.tmpdir(), "clip-maker-source-"));
  try {
    signal?.throwIfAborted();
    reportStage("downloading");
    // Metadata can select the Darija model. Generic Arabic leaves Auto free
    // to recognise speech in another language within the video.
    const speechLanguage = input.language === "auto" && language === "ar-ma" ? language : input.language;
    const allowWorkerWhisper = process.env.CLIP_MAKER_WORKER_TRANSCRIBE !== "0";
    const transcribeOnWorker = allowWorkerWhisper && (speechProvider(speechLanguage) === "local"
      || (input.language === "auto" && /^ar\b/.test(language)));
    const workerOptions = { signal, reportStage, reportProgress };
    let audioPath;
    try {
      const fromWorker = analysisRange || transcribeOnWorker
        ? await audioFromWorker(url, analysisRange, path3.join(tmpDir, "worker-source.mp3"), speechLanguage, {
          ...workerOptions, transcribe: transcribeOnWorker, fullDuration: meta.duration
        }) : null;
      if (fromWorker && analysisRange && Number.isFinite(fromWorker.metadata.duration) && fromWorker.metadata.duration > analysisRange.start) {
        analysisRange = { ...analysisRange, end: Math.min(analysisRange.end, fromWorker.metadata.duration) };
      }
      const download = fromWorker ?? (analysisRange ? await (async () => {
        const media = await openAnalysisRange(url, analysisRange);
        signal?.throwIfAborted();
        analysisRange = { ...analysisRange, end: analysisRange.start + media.length };
        const ffmpeg = await getFfmpeg();
        const audioPath = path3.join(tmpDir, "selected-range.wav");
        await promisify(execFile)(ffmpeg, [
          "-nostdin", "-v", "error", "-ss", String(media.offset), "-i", media.file,
          "-t", String(media.length), "-map", "0:a:0", "-ac", "1", "-ar", "16000", "-y", audioPath
        ], { timeout: 120000, signal, killSignal: "SIGKILL" });
        return { audioPath, metadata: media.sourceInfo };
      })() : await downloadSourceAudio(url, tmpDir, language, () => reportStage("transcribing"), signal, meta.duration));
      audioPath = download.audioPath;
      if (download.metadata) {
        const { title, duration, uploader, language: sourceLanguage } = download.metadata;
        if (typeof title === "string" && title) meta.title = title.slice(0, 512);
        if (Number.isFinite(duration) && duration > 0) meta.duration = duration;
        if (typeof uploader === "string") meta.uploader = uploader.slice(0, 512);
        /* The download names a Kick recording "master" too. */
        if (named) Object.assign(meta, named);
        if (language === "auto" && /^[a-z]{2,3}(?:-[a-z]{2})?$/i.test(sourceLanguage ?? "")) language = sourceLanguage;
        reportMetadata(result("none"));
        if (download.metadata.transcript) {
          const { text, words, language: detectedLanguage } = download.metadata.transcript;
          if (input.language === "auto" && /^[a-z]{2,3}(?:-[a-z]{2})?$/i.test(detectedLanguage ?? "")) language = detectedLanguage;
          /* A selected part was transcribed on its own: its word times
           * count from the start of the part. */
          if (analysisRange && download.rangeOffset != null) {
            const mapped = wordsWithinRange(cleanTimedWords(words).map(word => ({
              ...word, start: word.start + download.rangeOffset, end: word.end + download.rangeOffset
            })), analysisRange);
            return mapped.length ? result("whisper", mapped.map(word => word.word).join(" "), mapped)
              : result("none", "", [], "Whisper didn’t detect speech in the selected part.");
          }
          return text && words.length ? result("whisper", text, words) : result("none", "", [], "Whisper didn’t detect speech in this video.");
        }
      }
    } catch (error) {
      signal?.throwIfAborted();
      const details = redactDownloadError(String(error.stderr || error.message));
      console.warn("[Extract] Source audio unavailable:", details.slice(0, 600));
      const youtubeDenied = youtubeSourceId(url) && /403|429|forbidden|sign in|not a bot/i.test(details);
      /* "Check its times" sent people hunting for a typo when the download
       * worker had simply failed (it used to time out on long ranges). */
      const workerFailed = /download worker/i.test(details);
      const note = workerFailed
        ? "YouTube blocked this server, and the download worker couldn’t fetch the video either. Try again in a minute, or upload a copy of the video."
        : analysisRange
        ? "The selected range couldn’t be opened for transcription. Check its times, or try a shorter range."
        : youtubeDenied
        ? "YouTube blocked this server’s download. You can upload a copy of the video you own to transcribe it with Whisper."
        : "Clip Maker couldn’t prepare audio for Whisper. Try again or upload the original video.";
      return result("none", "", [], note);
    }
    reportStage("transcribing");
    try {
      const workerTranscription = allowWorkerWhisper && !transcribeOnWorker ? async (locale) => {
        const result = await audioFromWorker(url, analysisRange, path3.join(tmpDir, "worker-detected.mp3"), locale, {
          ...workerOptions, transcribe: true, fullDuration: meta.duration, prefetch: false
        });
        return result?.metadata.transcript;
      } : undefined;
      // Worker and local transcripts here both start at zero in the requested audio.
      const { text, words, language: detectedLanguage } = await transcribeWords(audioPath,
        input.language === "auto" && language === "ar-ma" ? language : speechLanguage, signal, reportProgress,
        { keywords: transcriptionKeywords(meta.title, meta.uploader), workerTranscription });
      if (input.language === "auto" && detectedLanguage) language = detectedLanguage;
      if (text && words.length) {
        if (!analysisRange) return result("whisper", text, words);
        const offset = analysisRange.start;
        const mapped = wordsWithinRange(words.map(word => ({ ...word, start: word.start + offset, end: word.end + offset })), analysisRange);
        if (mapped.length) return result("whisper", mapped.map(word => word.word).join(" "), mapped);
      }
      return result("none", "", [], "Whisper didn’t detect speech in this video.");
    } catch (error) {
      signal?.throwIfAborted();
      if (error instanceof GroqTranscriptionError) {
        throw new TRPCError2({ code: "BAD_REQUEST", message: error.message });
      }
      console.warn("[Extract] Local Whisper failed:", String(error.stderr || error.message).slice(0, 600));
      return result("none", "", [], "Local Whisper couldn’t transcribe this video. Try again with a shorter source or paste a transcript.");
    }
  } finally {
    await fs4.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
}
var sourceTranscriptionJobs = new Map();
/* extract.previewStream answers, by link. */
const previewStreams = new Map();
/* extract.kickStream answers, by channel. */
const kickStreams = new Map();
var runningSourceTranscriptions = 0;
/* A fixed 20-minute limit failed long videos that were transcribing fine,
 * just slowly. Instead a job fails when it stops moving for 10 minutes (no
 * progress report; waiting in the queue does not count), or after 2 hours. */
/* Visual analysis looks at the whole video at 360p. Downloading that takes
 * longer than analysis can wait for a long video, so it starts in the
 * background while Whisper transcribes. Keyed by the address: the video
 * record does not exist yet at that point. */
const analysisVideoKey = (url) => `src${shortHash(url)}`;
function prefetchAnalysisVideo(url) {
  hostVideoShared({ videoId: analysisVideoKey(url), sourceUrl: url, maxHeight: 360, noWorker: true })
    .catch((error) => console.warn(`[AI] Background download for visual analysis failed: ${String(error?.message ?? error).slice(0, 160)}`));
}
const SOURCE_IMPORT_STALL_MS = 10 * 60_000;
const SOURCE_IMPORT_HARD_CAP_MS = 120 * 60_000;
/* How long an import of this many seconds of video may take in all. Two
 * hours were enough while a full video could be an hour at most. A longer
 * one gets twice its own length: about what the large Whisper model needs
 * on a slow machine, with the WhisperX pass after it. */
function importBudgetMs(seconds) {
  return Math.max(SOURCE_IMPORT_HARD_CAP_MS, (Number.isFinite(seconds) && seconds > 0 ? seconds : 0) * 2_000);
}
/* A finished result is kept this long for the page to collect. It was five
 * minutes, which a tab left in the background during a long transcription
 * easily missed: the transcript was then gone and the page said the analysis
 * had expired. */
const SOURCE_RESULT_KEEP_MS = 2 * 3_600_000;
var extractRouter = router({
  /**
   * POST /api/trpc/extract.videoInfo
   * Returns metadata for a video URL without downloading it.
   */
  videoInfo: protectedProcedure.input(z.object({ url: z.string().url("Invalid URL") })).mutation(async ({ input }) => {
    try {
      const info = await getVideoInfo(input.url);
      return { success: true, ...info };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new TRPCError2({ code: "BAD_REQUEST", message: `Could not fetch video info: ${msg}` });
    }
  }),
  transcribe: protectedProcedure.input(sourceTranscriptionInput).mutation(({ input }) => transcribeSource(input)),
  /**
   * Where the browser can play a link that is neither YouTube nor a plain
   * file (a Kick VOD or clip, Twitch, ...), so the person can watch it while
   * choosing the part to analyze. The video then streams from the platform
   * to their browser; nothing passes through this server. Null when there is
   * no single stream with both picture and sound.
   */
  previewStream: protectedProcedure.input(z.object({ url: z.string().url() })).query(async ({ input }) => {
    const url = assertSafeUrl(input.url);
    if (youtubeSourceId(url)) return null;
    /* The recording of a Kick stream is the stream to play: nothing to look
     * up. Its length is whatever the playlist holds when the player opens it. */
    const recording = kickRecording(url);
    if (recording) return { url: recording.url, duration: 0, hls: true };
    const known = previewStreams.get(url);
    if (known && known.expires > Date.now()) return known.value;
    let value = null;
    try {
      const ytDlp = await getYtDlp();
      const { stdout } = await promisify(execFile)(ytDlp, [
        "--ignore-config", "--no-playlist", "--no-warnings", ...YTDLP_COOKIE_ARGS, ...YT_RUNTIME_ARGS,
        /* Small is enough to choose by, and starts quickly. */
        "-f", "b[height<=480][vcodec!=none][acodec!=none]/b[height<=720]/b",
        "--print", "%(url)s", "--print", "%(duration)s", "--print", "%(protocol)s", "--", url
      ], { timeout: 45e3, maxBuffer: 4 * 1024 * 1024, killSignal: "SIGKILL" });
      const [stream = "", duration = "", protocol = ""] = stdout.trim().split("\n");
      if (/^https:\/\/\S+$/.test(stream)) {
        value = { url: stream, duration: Number(duration) > 0 ? Number(duration) : 0, hls: /m3u8/.test(protocol) || /\.m3u8(\?|$)/i.test(stream) };
      }
    } catch (error) {
      console.warn(`[Extract] No browser preview for ${new URL(url).hostname}: ${redactDownloadError(String(error.stderr || error.message)).slice(0, 240)}`);
    }
    /* Stream addresses are signed and expire; a failure is retried sooner. */
    if (previewStreams.size >= 200) previewStreams.delete(previewStreams.keys().next().value);
    previewStreams.set(url, { value, expires: Date.now() + (value ? 10 : 1) * 60_000 });
    return value;
  }),
  /**
   * The stream behind a Kick channel link (kick.com/name): the one on air,
   * as far as it has been recorded, or the channel's last one. Null for any
   * other link. The page then works on `url`, the recording, as it would on
   * a video link: Kick writes it while the stream runs, about a minute
   * behind, so a stream can be clipped before it ends.
   */
  kickStream: protectedProcedure.input(z.object({ url: z.string().url() })).query(async ({ input }) => {
    const channel = kickChannel(input.url);
    if (!channel) return null;
    const known = kickStreams.get(channel);
    if (known && known.expires > Date.now()) return known.value;
    try {
      const value = await findKickStream(channel, { fromWorker: (name) => kickListFromWorker(name) });
      /* Briefly, for a link that is typed, pasted and corrected. */
      if (kickStreams.size >= 200) kickStreams.delete(kickStreams.keys().next().value);
      kickStreams.set(channel, { value, expires: Date.now() + 20_000 });
      return value;
    } catch (error) {
      if (error instanceof KickError) throw new TRPCError2({ code: "BAD_REQUEST", message: error.message });
      throw error;
    }
  }),
  startTranscription: protectedProcedure.input(sourceTranscriptionInput.extend({
    quickImport: z.boolean().default(false)
  })).mutation(({ input, ctx }) => {
    if (runningSourceTranscriptions >= 4) {
      throw new TRPCError2({ code: "TOO_MANY_REQUESTS", message: "Whisper is busy. Try again in a moment." });
    }
    assertSafeUrl(input.url);
    const id = crypto.randomUUID();
    const job = { userId: ctx.user.id, stage: "fetching-info", progress: 0, result: null, error: null };
    const controller = new AbortController();
    let metadata = {
      success: true, source: "none", title: "Untitled video", duration: 0, uploader: "",
      transcript: "", words: [], wordCount: 0, language: input.language
    };
    let releaseWait;
    const earlyResult = new Promise(resolve => { releaseWait = resolve; });
    job.finishEarly = (note) => {
      if (job.result || job.error || controller.signal.aborted) return;
      job.result = { ...metadata, note, skipped: true };
      controller.abort();
      releaseWait();
    };
    const startedAt = Date.now();
    let deadline = null;
    const giveUp = (message) => {
      if (job.result || job.error) return;
      job.error = message;
      controller.abort();
      releaseWait();
    };
    /* The allowance follows the length, which is known once the video's
     * details are in (`metadata`); a selected part counts as its own length. */
    const allowance = () => importBudgetMs(input.analysisRange
      ? input.analysisRange.end - input.analysisRange.start : metadata.duration);
    const watch = () => {
      clearTimeout(deadline);
      const cap = allowance();
      const left = cap - (Date.now() - startedAt);
      deadline = setTimeout(() => {
        if (Date.now() - startedAt >= allowance()) {
          const hours = Math.round(allowance() / 360_000) / 10;
          return giveUp(`Transcription took over ${hours} hours. Select a shorter part of the video first.`);
        }
        /* Waiting behind another video's transcription is not being stuck. */
        if (job.stage === "queued") return watch();
        giveUp("Transcription stopped making progress. Try again, or select a shorter part of the video first.");
      }, Math.max(1_000, Math.min(SOURCE_IMPORT_STALL_MS, left)));
      deadline?.unref?.();
    };
    watch();
    sourceTranscriptionJobs.set(id, job);
    runningSourceTranscriptions++;
    /* Once the audio is in (so the two downloads do not compete), fetch the
     * small copy of the video that visual analysis will need. */
    let prefetched = false;
    const onStage = (stage) => {
      if (stage === "transcribing" && !prefetched && !input.analysisRange) {
        prefetched = true;
        prefetchAnalysisVideo(input.url);
      }
    };
    const work = transcribeSource(input, (stage) => { job.stage = stage; onStage(stage); watch(); }, {
      signal: controller.signal,
      reportMetadata: (value) => { metadata = value; },
      reportProgress: ({ stage, progress }) => { job.stage = stage; job.progress = progress; watch(); }
    }).then((result) => {
      if (!controller.signal.aborted) job.result = result;
    }, (error) => {
      if (controller.signal.aborted) return;
      job.error = error instanceof TRPCError2 ? error.message : "Couldn’t analyse this video. Try again.";
      console.warn("[Extract] Transcription job failed:", error.message);
    }).finally(() => {
      clearTimeout(deadline);
      runningSourceTranscriptions--;
      setTimeout(() => sourceTranscriptionJobs.delete(id), SOURCE_RESULT_KEEP_MS).unref();
    });
    job.finished = Promise.race([work, earlyResult]);
    return { id };
  }),
  skipTranscription: protectedProcedure.input(z.object({ id: z.string().uuid() })).mutation(({ input, ctx }) => {
    const job = sourceTranscriptionJobs.get(input.id);
    if (!job || job.userId !== ctx.user.id) {
      throw new TRPCError2({ code: "NOT_FOUND", message: "This analysis expired. Start it again." });
    }
    job.finishEarly("Choose a clip and Clip Maker can add its captions during export.");
    return { success: true };
  }),
  transcriptionStatus: protectedProcedure.input(z.object({
    id: z.string().uuid(), wait: z.boolean().default(false)
  })).query(async ({ input, ctx }) => {
    const job = sourceTranscriptionJobs.get(input.id);
    if (!job || job.userId !== ctx.user.id) {
      throw new TRPCError2({ code: "NOT_FOUND", message: "This analysis expired. Start it again." });
    }
    ctx.res.setHeader("Cache-Control", "no-store");
    if (input.wait && !job.result && !job.error) {
      // Keep a request active during inference on hosts that throttle idle CPU.
      let timer;
      await Promise.race([
        job.finished,
        new Promise(resolve => { timer = setTimeout(resolve, 12_000); }),
      ]).finally(() => clearTimeout(timer));
    }
    return { stage: job.stage, progress: job.progress, result: job.result, error: job.error };
  }),
  /**
   * POST /api/trpc/extract.uploadTranscribe
   * Accepts a base64-encoded audio/video file, extracts audio with ffmpeg,
   * and transcribes it with self-hosted Whisper.
   * Supports chunking for files longer than ~30 min.
   */
  uploadTranscribe: protectedProcedure.input(z.object({
    fileBase64: z.string().min(1),
    fileName: z.string(),
    apiKey: z.string().optional(),
    language: z.string().default("en")
  })).mutation(async ({ input }) => {
    const tmpDir = await fs4.mkdtemp(path3.join(os2.tmpdir(), "shortspro-upload-"));
    const ext = path3.extname(input.fileName).toLowerCase() || ".mp4";
    const inputPath = path3.join(tmpDir, `input${ext}`);
    const audioPath = path3.join(tmpDir, "audio_16k.mp3");
    try {
      const ffmpeg = await getFfmpeg();
      if (!ffmpeg) {
        throw new TRPCError2({ code: "PRECONDITION_FAILED", message: FFMPEG_MISSING });
      }
      const fileBuffer = Buffer.from(input.fileBase64, "base64");
      await fs4.writeFile(inputPath, fileBuffer);
      await execAsync(
        `${q(ffmpeg)} -i "${inputPath}" -ar 16000 -ac 1 -b:a 64k "${audioPath}" -y -loglevel error`,
        { timeout: 12e4 }
      );
      const { text: transcript, words } = await transcribeWords(audioPath, input.language);
      return {
        success: true,
        transcript: transcript.trim(),
        wordCount: words.length,
        words,
        source: "whisper"
      };
    } finally {
      await fs4.rm(tmpDir, { recursive: true, force: true }).catch(() => {
      });
    }
  })
});

// server/routers/gemini.ts
import { z as z2 } from "zod";
import { TRPCError as TRPCError3 } from "@trpc/server";

// server/openai.ts
/*
 * The AI steps (finding highlights, writing titles and hooks) call the OpenAI
 * API directly.
 *
 *   OPENAI_API_KEY      the API key (required)
 *   OPENAI_MODEL        the model, e.g. "gpt-5-mini" (default) or "gpt-5"
 *   OPENAI_BASE_URL     optional, for a compatible endpoint or a test stand-in
 *
 * CLIP_MAKER_AI_MODEL is still read if OPENAI_MODEL is not set; a "provider/"
 * prefix left over from the old router ("openai/gpt-5") is dropped.
 */
var AI_DEFAULT_MODEL = "gpt-5-mini";
function aiBaseUrl() {
  return (process.env.OPENAI_BASE_URL?.trim() || "https://api.openai.com/v1").replace(/\/+$/, "");
}
function aiKey() {
  const key = process.env.OPENAI_API_KEY?.trim();
  if (!key) throw new Error("OPENAI_API_KEY is not set on the server.");
  return key;
}
/** The model to use. The browser no longer chooses: the server setting decides. */
function aiModel() {
  const chosen = process.env.OPENAI_MODEL?.trim() || process.env.CLIP_MAKER_AI_MODEL?.trim() || AI_DEFAULT_MODEL;
  return chosen.replace(/^openai\//, "");
}
/*
 * Settings a model has refused, learnt from its error replies. Reasoning
 * models (gpt-5, o-series) refuse a temperature; some models refuse JSON mode.
 * Each refusal is remembered per model so it is only paid for once.
 */
var aiRefused = new Map();
async function aiChat(opts) {
  const model = opts.model;
  const refused = aiRefused.get(model) ?? new Set();
  for (let attempt = 0; attempt < 4; attempt++) {
    const requestBudget = opts.deadline ? Math.min(240000, opts.deadline - Date.now()) : 240000;
    if (requestBudget < 1000) throw new Error("Analysis took too long. Retry to reuse the prepared video.");
    const body = {
      model,
      messages: opts.messages,
      max_completion_tokens: opts.max_tokens ?? 2048,
      ...!refused.has("temperature") && opts.temperature != null ? { temperature: opts.temperature } : {},
      ...!refused.has("response_format") ? { response_format: { type: "json_object" } } : {},
      ...process.env.OPENAI_REASONING_EFFORT?.trim() && !refused.has("reasoning_effort") ? { reasoning_effort: process.env.OPENAI_REASONING_EFFORT.trim() } : {}
    };
    const res = await fetch(`${aiBaseUrl()}/chat/completions`, {
      method: "POST",
      headers: { "Authorization": `Bearer ${aiKey()}`, "Content-Type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(Math.floor(requestBudget))
    });
    if (res.ok) {
      const response = await res.json();
      return { response, modelUsed: response.model || model };
    }
    const errText = await res.text().catch(() => res.statusText);
    const param = res.status === 400 && /"param"\s*:\s*"(temperature|response_format|reasoning_effort)"/.exec(errText)?.[1]
      || res.status === 400 && ["temperature", "response_format", "reasoning_effort"].find((name) => body[name] !== void 0 && new RegExp(`unsupported[^.]*${name}|${name}[^.]*(not supported|unsupported|does not support)`, "i").test(errText));
    if (param && !refused.has(param)) {
      refused.add(param);
      aiRefused.set(model, refused);
      continue;
    }
    throw Object.assign(new Error(`OpenAI API error ${res.status}: ${errText.slice(0, 400)}`), { status: res.status });
  }
  throw new Error("OpenAI API: the request kept being refused.");
}
/**
 * Asks the model and makes sure it actually wrote something.
 *
 * A model that thinks before it answers spends part of its token allowance on
 * that thinking, and if the allowance runs out first the reply has no text at
 * all. Such a reply is asked again with four times the room.
 */
async function aiAnswer(opts) {
  const empty = (result) => !aiContent(result.response).trim();
  const report = (result) => {
    const choice = result.response?.choices?.[0];
    console.warn(`[AI] ${result.modelUsed} returned no text (finish_reason=${choice?.finish_reason ?? "?"}, usage=${JSON.stringify(result.response?.usage ?? null)}).`);
  };
  const result = await aiChat(opts);
  if (!empty(result)) return result;
  report(result);
  const again = await aiChat({ ...opts, max_tokens: Math.max(32768, (opts.max_tokens ?? 2048) * 4) });
  if (empty(again)) report(again);
  return again;
}
async function aiListModels() {
  const res = await fetch(`${aiBaseUrl()}/models`, { headers: { "Authorization": `Bearer ${aiKey()}` }, signal: AbortSignal.timeout(2e4) });
  if (!res.ok) {
    const errText = await res.text().catch(() => res.statusText);
    throw new Error(`OpenAI models error ${res.status}: ${errText.slice(0, 300)}`);
  }
  const data = await res.json();
  return data.data ?? [];
}
function aiContent(response) {
  const content = response?.choices?.[0]?.message?.content;
  return typeof content === "string" ? content : "";
}
function aiTruncated(response) {
  const reason = response.choices?.[0]?.finish_reason;
  return reason === "length" || reason === "max_tokens";
}
function extractJsonBlock(text2) {
  const startObj = text2.indexOf("{");
  const startArr = text2.indexOf("[");
  const candidates = [startObj, startArr].filter((i) => i !== -1);
  if (candidates.length === 0) return null;
  const start = Math.min(...candidates);
  return text2.slice(start);
}
function repairTruncatedJson(input) {
  const stack = [];
  let inString = false;
  let escaped = false;
  let lastSafe = -1;
  for (let i = 0; i < input.length; i++) {
    const ch = input[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
      continue;
    }
    if (ch === "{" || ch === "[") {
      stack.push(ch);
      continue;
    }
    if (ch === "}" || ch === "]") {
      stack.pop();
      if (stack.length > 0) lastSafe = i;
      continue;
    }
    if (ch === ",") {
      if (stack.length > 0) lastSafe = i - 1;
      continue;
    }
  }
  if (!inString && stack.length === 0) return input;
  let out = lastSafe >= 0 ? input.slice(0, lastSafe + 1) : input;
  const open = [];
  let s = false;
  let esc = false;
  for (const ch of out) {
    if (s) {
      if (esc) esc = false;
      else if (ch === "\\") esc = true;
      else if (ch === '"') s = false;
      continue;
    }
    if (ch === '"') s = true;
    else if (ch === "{" || ch === "[") open.push(ch);
    else if (ch === "}" || ch === "]") open.pop();
  }
  if (s) out += '"';
  out = out.replace(/,\s*$/, "");
  while (open.length > 0) out += open.pop() === "{" ? "}" : "]";
  return out;
}
function aiParseJSON(response) {
  const raw = aiContent(response).trim();
  if (!raw) {
    throw new Error("The model returned an empty response. Try again or pick a different model.");
  }
  let content = raw.replace(/^```(?:json)?\s*/i, "").replace(/\s*```\s*$/i, "").trim();
  try {
    return JSON.parse(content);
  } catch {
  }
  const block = extractJsonBlock(content);
  if (block) {
    try {
      return JSON.parse(block);
    } catch {
    }
    try {
      return JSON.parse(repairTruncatedJson(block));
    } catch {
    }
  }
  const hint = aiTruncated(response) ? "The response hit the token limit and was cut off. Try a shorter transcript." : "The model did not return valid JSON.";
  throw new Error(`${hint} Raw output started with: ${raw.slice(0, 120)}`);
}

// server/routers/gemini.ts
const highlightTime = z2.preprocess(value => {
  if (typeof value !== "string" || !value.includes(":")) return value;
  const match = /^(\d+(?::\d{1,2}){1,2})(\.\d+)?$/.exec(value.trim());
  const seconds = match ? parseAnalysisTime(match[1]) : null;
  return seconds == null ? value : seconds + Number(match[2] ?? 0);
}, z2.union([z2.number(), z2.string().trim().min(1)]).pipe(z2.coerce.number().finite()));
function highlightEvidence(value) {
  const key = Array.isArray(value) && value.every(part => typeof part === "string") ? value.join(" ").trim().toLowerCase()
    : typeof value === "string" ? value.trim().toLowerCase() : value;
  if (typeof key !== "string") return key;
  const signals = key.split(/[\s_+&/,|-]+/).filter(signal => signal && signal !== "and");
  if (key === "both" || key === "mixed" || signals.some(s => ["visual", "frames", "video"].includes(s))
    && signals.every(s => ["speech", "dialogue", "transcript", "audio", "visual", "frames", "video"].includes(s))) return "visual";
  if (["dialogue", "transcript", "audio"].includes(key)) return "speech";
  return key;
}
var HighlightSchema = z2.object({
  id: z2.coerce.number().optional().catch(void 0),
  title: z2.string(),
  startTime: highlightTime,
  endTime: highlightTime,
  engagementScore: z2.coerce.number().catch(75),
  kind: z2.string().optional().catch(void 0),
  montage: z2.string().optional().catch(void 0),
  hook: z2.string().optional().catch(void 0),
  payoff: z2.string().optional().catch(void 0),
  reason: z2.string().catch(""),
  evidence: z2.preprocess(highlightEvidence, z2.enum(["speech", "visual"]).default("speech")),
  visualBeat: z2.object({ eventTime: highlightTime, reactionTime: highlightTime }).optional().catch(void 0)
});
function parseHighlightAnswer(response, pass) {
  try {
    const result = aiParseJSON(response);
    const items = Array.isArray(result) ? result : result?.highlights;
    const invalid = new Set();
    const highlights = (Array.isArray(items) ? items : []).flatMap(item => {
      const candidate = HighlightSchema.safeParse(item && typeof item === "object" ? {
        ...item,
        startTime: item.startTime ?? item.start_time ?? item.start,
        endTime: item.endTime ?? item.end_time ?? item.end
      } : item);
      if (candidate.success) return [candidate.data];
      for (const issue of candidate.error.issues) invalid.add(issue.path[0] ?? "candidate");
      return [];
    });
    if (highlights.length) return { ...result, highlights };
    const received = Array.isArray(items) ? items.length : 0;
    console.warn(`[AI] ${pass} returned no usable candidates (received=${received}${invalid.size ? `, invalid fields=${[...invalid].join(",")}` : ""}).`);
  } catch {
    console.warn(`[AI] ${pass} returned an unreadable candidate list.`);
  }
  return { highlights: [] };
}
const aiClipStyle = z2.enum(AI_VIDEO_STYLES);
const stylePick = z2.object({ id: z2.coerce.number().int().positive(), style: aiClipStyle });
function normalizeClipStyle(style) {
  const parsed = aiClipStyle.safeParse(typeof style === "string" ? style.trim().toLowerCase() : style);
  return parsed.success ? parsed.data : undefined;
}

function fallbackClipStyle(clip) {
  if (clip.evidence === "visual") return clip.montage ?? "normal";
  switch (clip.kind) {
    case "joke": return "viral";
    case "story": return "cinematic";
    case "debate": return "dynamic";
    case "insight": return "podcast";
    default: return clip.montage ?? "normal";
  }
}

async function selectClipStyles(clips, lines, deadline) {
  const suggested = clips.map(clip => ({ ...clip, montage: normalizeClipStyle(clip.montage) }));
  const uniform = new Set(suggested.map(clip => clip.montage)).size === 1;
  const needsReview = suggested.length > 1 && (uniform || suggested.some(clip => !clip.montage));
  const choices = new Map();
  if (needsReview && deadline - Date.now() > 8_000) {
    const { system, user } = buildClipStylePrompt(suggested, lines);
    try {
      const { response } = await aiAnswer({
        model: aiModel(), messages: [{ role: "system", content: system }, { role: "user", content: user }],
        deadline: Math.min(deadline, Date.now() + 30_000), max_tokens: 2500,
      });
      const { styles } = aiParseJSON(response) ?? {};
      for (const item of Array.isArray(styles) ? styles : []) {
        const pick = stylePick.safeParse({ id: item?.id, style: normalizeClipStyle(item?.style) });
        if (pick.success && !choices.has(pick.data.id)) choices.set(pick.data.id, pick.data.style);
      }
    } catch (error) {
      console.warn(`[AI] Clip style review unavailable (status=${error?.status ?? error?.name ?? "unknown"}).`);
    }
  }
  return suggested.map(clip => {
    if (clip.montage === "gaming" && clip.evidence === "visual") return clip;
    const style = choices.get(clip.id);
    const reviewed = style === "gaming" && clip.montage !== "gaming" ? undefined : style;
    const original = !uniform || !needsReview || choices.size > 0 ? clip.montage : undefined;
    return { ...clip, montage: reviewed ?? original ?? fallbackClipStyle(clip) };
  });
}
const titleLanguages = {
  "ar-ma": "Moroccan Darija in Arabic script",
  ar: "Arabic",
  en: "English",
  es: "Spanish",
  fr: "French",
  de: "German",
  pt: "Portuguese",
  ja: "Japanese",
  zh: "Chinese",
  hi: "Hindi",
  ko: "Korean"
};
const titleLanguageInput = z2.enum(["auto", ...Object.keys(titleLanguages)]).default("auto");
function titleLanguageInstruction(language, sourceText = "") {
  const choice = titleLanguages[language] || detectTextLanguage(sourceText);
  /* "Same as video" and the speakers talk Arabic: titles read best in their
   * own dialect (Egyptian, Gulf, Levantine...), the way a viral post for that
   * audience is written. Formal Arabic reads like a news headline. */
  const dialect = !titleLanguages[language] && choice === "Arabic"
    ? " Write the titles and reelTitle in the dialect the speakers use (Egyptian, Gulf, Levantine, Moroccan or other), as a viral post for that audience would read, not in formal Modern Standard Arabic unless they speak it. The reason may be plain Arabic."
    : "";
  return choice
    ? `LANGUAGE: write every title, reelTitle, reason and any other generated text in ${choice}.${choice === "English" ? "" : " This is required even though these instructions are in English. Do not translate into English."}${dialect} Keep the JSON keys and the "kind" and "montage" values in English.`
    : "LANGUAGE: write every title, reelTitle, reason and any other generated text in the same language and dialect as the transcript, NOT in English unless the transcript is English. For Moroccan Darija, use natural Moroccan expressions and Arabic script. Keep the JSON keys and the \"kind\" and \"montage\" values in English.";
}
var geminiRouter = router({
  /**
   * GET /api/trpc/gemini.models
   * The model the server uses (OPENAI_MODEL).
   */
  models: publicProcedure.input(z2.object({ apiKey: z2.string().optional() })).query(async () => {
    /* One model, chosen on the server with OPENAI_MODEL. */
    return [{ id: aiModel(), provider: "openai" }];
  }),
  /**
   * POST /api/trpc/gemini.detectHighlights
   * Sends a video transcript to the OpenAI model set in OPENAI_MODEL
   * and returns the top 5 most viral/engaging clip suggestions.
   */
  detectHighlights: protectedProcedure.input(z2.object({
    /* Three hours of speech is about 200,000 characters with its timings. */
    transcript: z2.string().max(3000000).default(""),
    videoId: z2.number().int().positive().optional(),
    analysisRange: analysisRangeInput.optional(),
    contentType: z2.enum(["auto", "interview", "sport", "music", "comedy", "gaming", "mixed"]).default("auto"),
    transcriptWords: z2.array(z2.object({ word: z2.string(), start: z2.number().nonnegative(), end: z2.number().optional(), speaker: z2.string().max(4).optional() })).optional(),
    /** YouTube's most-replayed curve and chapter list, when the source has them. */
    heatmap: z2.array(z2.object({ start: z2.number(), end: z2.number(), value: z2.number() })).max(2000).optional(),
    chapters: z2.array(z2.object({ start: z2.number(), end: z2.number().optional(), title: z2.string() })).max(200).optional(),
    videoDuration: z2.number().optional(),
    titleLanguage: titleLanguageInput,
    autoStyle: z2.boolean().default(true),
    model: z2.string().default("google-ai-studio/gemini-3-flash-preview"),
    apiKey: z2.string().min(1, "API key placeholder is required"),
    /** Pick candidates for one ranked source instead of five moments from one video. */
    rankingMode: z2.boolean().default(false),
    rank: z2.number().int().min(1).max(99).optional(),
    /** The source video's own title and channel: where the names people search for are. */
    sourceTitle: z2.string().max(200).optional(),
    channel: z2.string().max(200).optional()
  })).mutation(async ({ input, ctx }) => {
    // Resolve only a video owned by the signed-in user. Never accept a local
    // file or a third-party media URL from the analysis request.
    const video = input.videoId ? await getVideoById(input.videoId, ctx.user.id) : null;
    if (input.videoId && !video) throw new TRPCError3({ code: "NOT_FOUND", message: "Video not found" });
    let range;
    try {
      range = rangeForDuration(input.analysisRange, video?.duration || input.videoDuration);
    } catch (error) {
      throw new TRPCError3({ code: "BAD_REQUEST", message: error.message });
    }
    const sourceOffset = range?.start ?? 0;
    const analysisDuration = range ? range.end - range.start : video?.duration || input.videoDuration;
    const deadline = Date.now() + 270000;
    const words = (input.transcriptWords ?? []).filter((w) => w.word.trim());
    const timedWords = range ? wordsWithinRange(words, range).map(w => ({
      ...w, start: w.start - sourceOffset, end: w.end - sourceOffset
    })) : words;
    const lines = timedWords.length >= 5 ? transcriptLines(timedWords) : [];
    const voices = voiceCount(lines);
    /* The copy of the video the app already holds, when there is one. */
    const hostedSource = video && input.rankingMode !== true && video.hostedStatus === "ready" && (video.hostedOffset ?? 0) <= sourceOffset
      ? (async () => {
        const hosted = await ensureLocalMedia(video.hostedUrl).catch(() => null);
        const info = hosted ? await probeMedia(hosted).catch(() => null) : null;
        const slice = hostedAnalysisSlice(info?.duration, video.hostedOffset ?? 0, range, video.duration || input.videoDuration);
        return slice ? { file: hosted, slice } : null;
      })() : Promise.resolve(null);
    /* What the sound track holds between the words: laughter, applause, a
     * shout. auto-editor measures it (server/auto-editor.mjs) and it is
     * written into the transcript, so the model can see that a line landed. */
    const hear = async (file, slice) => {
      const activity = await soundActivity({ file, offset: slice.offset, duration: slice.duration, timeout: 45000 });
      return activity ? soundEvents(activity.loud, timedWords, { duration: slice.duration }) : [];
    };
    let sounds = lines.length
      ? await withinBudget(hostedSource.then(source => source ? hear(source.file, source.slice) : []), 20000).catch(() => [])
      : [];
    let transcript = lines.length ? formatTimedTranscript(lines, { sounds })
      : range && words.length ? timedWords.map(w => w.word).join(" ") : input.transcript;
    const allPeaks = replayPeaks(input.heatmap);
    const peaks = range ? allPeaks.filter(p => p.end > range.start && p.start < range.end).map(p => ({
      ...p, start: Math.max(p.start, range.start) - sourceOffset, end: Math.min(p.end, range.end) - sourceOffset
    })) : allPeaks;
    const chapters = (input.chapters ?? []).filter(c => !range || c.start >= range.start && c.start < range.end)
      .map(c => ({ ...c, start: c.start - sourceOffset }));
    const targetCount = input.rankingMode ? 3 : clipCountFor(analysisDuration);
    const prompts = buildHighlightPrompts({
      transcript,
      timed: lines.length > 0,
      videoDuration: analysisDuration,
      peaks,
      chapters,
      // A few alternate candidates survive timing adjustments and deduping.
      count: Math.min(12, targetCount + 3),
      videoTitle: input.sourceTitle ?? "",
      channel: input.channel ?? "",
      voices,
      sounds: sounds.length > 0
    });
    const timingNote = lines.length
      ? `Each transcript line is "[start-end] text" in seconds. Start a clip at the start of one line and end it at the end of a later line.`
      : "";
    const rankingMode = input.rankingMode === true;
    const rank = input.rank ?? 1;
    const systemPrompt = rankingMode
      ? `You are an expert short-form ranking editor. Select the strongest self-contained video moments from ONE source for a ranked countdown reel. The selected moment must make sense without the surrounding video, open with a clear hook, and end on a payoff. Generate clean, short, all-caps display titles. Return only valid JSON.`
      : prompts.system;
    const userPrompt = rankingMode
      ? `Choose the best 3 candidate clips from this source for rank #${rank} in a multi-source countdown. Source title: ${input.sourceTitle || "Untitled source"}. Each candidate must be 8-15 seconds, have a strong opening and a complete payoff. Do not repeat or overlap candidates. ${timingNote}

TRANSCRIPT:
${transcript}
${input.videoDuration ? `\nTotal video duration: ${Math.floor(input.videoDuration / 60)}m ${Math.floor(input.videoDuration % 60)}s` : ""}

Return exactly this JSON:
{
  "highlights": [
    {
      "id": 1,
      "title": "SHORT ALL-CAPS TITLE, MAX 8 WORDS",
      "startTime": <integer seconds>,
      "endTime": <integer seconds>,
      "engagementScore": <integer 60-99>,
      "reason": "One sentence explaining why this works at rank #${rank}"
    }
  ],
  "reelTitle": "A SHORT ALL-CAPS LABEL FOR THIS RANK"
}
Rules: return exactly 3 highlights sorted from strongest to weakest. Every endTime must be no more than 15 seconds after its startTime.`
      : prompts.user;
    try {
      const languageRule = titleLanguageInstruction(input.titleLanguage, input.transcript);
      /* A long video is also searched part by part, all parts at once, so
       * moments deep in the video get the same attention as the start. */
      const parts = rankingMode ? [] : transcriptWindows(lines, { duration: analysisDuration, minSeconds: 900 });
      const perPart = parts.length ? Math.min(6, Math.max(3, Math.ceil(targetCount * 2 / parts.length) + 1)) : 0;
      const searchPart = async (part) => {
        const from = part[0].start, to = part[part.length - 1].end;
        const heardHere = sounds.filter(s => s.end > from && s.start < to);
        const p = buildHighlightPrompts({
          voices: voiceCount(part),
          sounds: heardHere.length > 0,
          transcript: formatTimedTranscript(part, { sounds: heardHere }),
          timed: true,
          videoDuration: analysisDuration,
          peaks: peaks.filter(pk => pk.end > from && pk.start < to),
          chapters: chapters.filter(c => c.start >= from && c.start < to),
          count: perPart,
          videoTitle: input.sourceTitle ?? "",
          channel: input.channel ?? ""
        });
        const { response: answer } = await aiAnswer({
          model: aiModel(),
          messages: [
            { role: "system", content: `${p.system}\n${languageRule}` },
            { role: "user", content: `This is one part of a longer video, from ${Math.floor(from)}s to ${Math.ceil(to)}s. Choose only from this part.\n\n${p.user}\n\n${languageRule}` }
          ],
          deadline: deadline - 70000,
          temperature: 0.4,
          max_tokens: 8192
        });
        return parseHighlightAnswer(answer, "Transcript window").highlights.map(clip => ({ ...clip, evidence: "speech" }));
      };
      const partsJob = Promise.all(parts.map(part => searchPart(part).catch(error => {
        console.warn(`[AI] Part ${Math.floor(part[0].start)}s: ${String(error?.message ?? error).slice(0, 160)}`);
        return [];
      })));
      let media = null;
      let visualWarning = "";
      if (video && !rankingMode) {
        try {
          let file = null;
          let slice = null;
          const held = await hostedSource;
          if (held) ({ file, slice } = held);
          if (!file && range && video.sourceType === "url") {
            const selected = await withinBudget(openAnalysisRange(video.sourceUrl, range), 60000);
            file = selected.file;
            slice = { duration: selected.length, offset: selected.offset };
          } else if (!range && !file && video.sourceType === "url") {
            /* Usually already downloaded, or nearly, while Whisper ran. */
            const full = await withinBudget(hostVideoShared({ videoId: analysisVideoKey(video.sourceUrl), sourceUrl: video.sourceUrl, maxHeight: 360, noWorker: true }), 60000);
            file = path5.join(VIDEOS_DIR, full.fileName);
            slice = { duration: full.duration, offset: 0 };
          }
          const ffmpeg = await findFfmpeg();
          if (file && slice?.duration > 0 && ffmpeg) {
            /* A video that was only just fetched has not been listened to yet. */
            const [evidence, heardLate] = await Promise.all([
              readMediaEvidence({ file, ...slice, ffmpeg, peaks,
                deadline: Math.min(deadline - 90000, Date.now() + 60000) }),
              !sounds.length && lines.length ? withinBudget(hear(file, slice), 30000).catch(() => []) : [],
            ]);
            if (heardLate.length) {
              sounds = heardLate;
              transcript = formatTimedTranscript(lines, { sounds });
            }
            if (evidence.frames.length >= 2) media = { ...evidence, file, ...slice, ffmpeg };
          }
          if (!media) visualWarning = "Video frames are unavailable. These suggestions use speech only.";
        } catch (error) {
          console.warn(`[AI] Visual evidence unavailable for video ${video.id}: ${String(error.message).slice(0, 160)}`);
          visualWarning = video.sourceType === "url" && youtubeSourceId(video.sourceUrl) && /not a bot|sign in to confirm/i.test(error.message)
            ? "YouTube didn’t provide the video frames. These suggestions use speech only."
            : "The video could not be opened for visual analysis. These suggestions use speech only.";
        }
      }
      if (!media && transcript.trim().length < 10) {
        throw new TRPCError3({ code: "PRECONDITION_FAILED", message: "No usable speech or video frames were available. Upload a video excerpt for visual analysis, or choose clip times manually." });
      }
      const signalRules = transcriptSignalRules({ voices, sounds: sounds.length > 0 });
      const messages = media ? [
        { role: "system", content: `${MEDIA_EDITOR_RULES}\n${signalRules ? `${signalRules}\n` : ""}${languageRule}` },
        { role: "user", content: [
          { type: "text", text: `Video: ${input.sourceTitle || video.title || "Untitled"}. Requested type: ${input.contentType} (auto means classify the evidence). Duration: ${media.duration}s. Suggest ${Math.min(12, targetCount + 3)} candidates for ${targetCount} final clips. All supplied times are seconds from the beginning of the selected video or excerpt. Return startTime and endTime as numbers on that same timeline. Transcript:\n${transcript || "No speech detected."}\nLoudness peaks (seconds/dB, NOT music recognition): ${JSON.stringify(media.sound)}\nReplay peaks: ${JSON.stringify(peaks)}\nFrame-change times: ${media.motion.map(p => p.time).join(", ") || "none"}. Compare nearby frames on both sides of a change for action, a short reveal or a reaction. Sampled frames follow; do not assume they show every event in the video.` },
          ...frameContent(media.frames)
        ] }
      ] : [
        { role: "system", content: `${systemPrompt}\n${languageRule}` },
        { role: "user", content: `${userPrompt}\n\n${languageRule}` }
      ];
      const mainJob = aiAnswer({
        model: aiModel(),
        messages,
        deadline: media ? deadline - 60000 : deadline,
        // Low enough to keep timestamps faithful to the transcript lines.
        temperature: 0.4,
        // Headroom so the highlights are never cut off mid-object, and so a
        // model that reasons first still has room left to write them.
        max_tokens: 8192
      });
      /* With parts to fall back on, a failed whole-video pass is not fatal. */
      const main = await (parts.length || (media && transcript.trim().length >= 10) ? mainJob.catch(error => {
        console.warn(`[AI] Whole-video pass failed (status=${error?.status ?? error?.name ?? "unknown"}). Trying remaining analysis paths.`);
        return null;
      }) : mainJob);
      const response = main?.response;
      const modelUsed = main?.modelUsed ?? aiModel();
      console.log(`[AI] Highlights analysed by ${modelUsed}${parts.length ? ` (and ${parts.length} parts)` : ""}.`);
      let parsed = response ? parseHighlightAnswer(response, "Whole-video analysis") : { highlights: [] };
      const retryVisual = media && !parsed.highlights.length && (response || transcript.trim().length < 10) && deadline - Date.now() > 65_000;
      const windows = media?.reactionWindows ?? [];
      const focusVisual = windows.length > 0 && deadline - Date.now() > 65_000
        && !parsed.highlights.some(h => h.evidence === "visual" && h.visualBeat && frameReaction(h, media.duration));
      let focused = [];
      if (retryVisual || focusVisual) {
        try {
          const { response: retry } = await aiAnswer({
            model: aiModel(),
            messages: [
              { role: "system", content: `${MEDIA_EDITOR_RULES}\n${languageRule}` },
              { role: "user", content: [
                { type: "text", text: `Find up to ${Math.min(targetCount, 4)} complete visible actions in these frames. Duration: ${media.duration}s. This pass uses frames only. Prioritize an entrance, reveal or visual gag followed by a visible streamer reaction. Check small facecams, especially in the corners. For each reaction set kind "reaction" and include visualBeat with eventTime and reactionTime from distinct frames. Use these two beats to set startTime before the reveal and endTime after the response. Describe what happened in reason. Return JSON {"highlights":[{"title":"...","reason":"...","startTime":0,"endTime":10,"engagementScore":80,"evidence":"visual"}]}. The numbers are only examples. Return an empty list if the frames do not establish a moment.` },
                ...(windows.length ? reactionContent(windows) : frameContent(media.frames)),
              ] },
            ],
            deadline: Math.min(deadline - 45_000, Date.now() + 25_000),
            max_tokens: 4096,
          });
          const recovered = parseHighlightAnswer(retry, "Visual recovery pass");
          if (retryVisual) parsed = recovered;
          else focused = recovered.highlights.filter(h => h.evidence === "visual" && h.visualBeat);
        } catch (error) {
          console.warn(`[AI] Visual recovery failed (status=${error?.status ?? error?.name ?? "unknown"}).`);
        }
      }
      /* Land every clip on real speech boundaries and drop overlapping picks. */
      const duration = media?.duration || analysisDuration;
      const inBounds = h => Number.isFinite(h.startTime) && Number.isFinite(h.endTime)
        && h.startTime >= 0 && h.endTime > h.startTime && (!duration || h.endTime <= duration + 0.1)
        && h.endTime - h.startTime <= 95;
      const visual = media ? [...focused, ...parsed.highlights].filter(h => h.evidence === "visual" && inBounds(h))
        .map(h => frameReaction(h, duration))
        .filter(h => h && media.frames.some(f => f.time >= h.startTime && f.time <= h.endTime)) : [];
      let verified = [];
      if (media && visual.length) {
        try {
          verified = await verifyVisualHighlights({ highlights: visual, ...media, deadline,
            ask: opts => aiAnswer({ ...opts, model: aiModel() }), parse: aiParseJSON });
        } catch {
          visualWarning = "Visual clip verification did not finish. Only supported spoken clips are shown; retry to check visual moments.";
        }
      }
      if (!visualWarning && !verified.length && (retryVisual || visual.length)) {
        visualWarning = "No visual highlights could be confirmed. These suggestions use speech.";
      }
      const fromParts = (await partsJob).flat();
      const highlights = [...parsed.highlights, ...focused, ...fromParts];
      const spoken = transcript.trim().length >= 10 ? filterSpeechHighlights(highlights.filter(h => h.evidence === "speech" && inBounds(h)), timedWords) : [];
      const snapped = filterSpeechHighlights(snapHighlights(spoken, timedWords, {
        videoDuration: duration,
        sounds,
        ...(rankingMode ? { minSeconds: 5, maxSeconds: 15, reach: 2, growTo: 0 } : {}),
      }), timedWords);
      // Deduplicate the combined list without moving visual events to speech.
      const reactions = verified.filter(h => h.visualBeat && h.engagementScore >= 75);
      const pool = snapHighlights([...snapped.filter(h => !reactions.some(reaction => highlightsOverlap(h, reaction))), ...verified], [], {
        videoDuration: duration, growTo: 0, maxSeconds: rankingMode ? 15 : 95
      });
      const bestReaction = pool.find(h => h.evidence === "visual" && h.visualBeat && h.engagementScore >= 75);
      let ordered = pool.slice(0, targetCount);
      /* Candidates found part by part were each the best of their own part.
       * One more look compares them side by side, keeps the best of the whole
       * video and sharpens their titles. */
      let judged = false;
      if (fromParts.length && pool.length > targetCount && deadline - Date.now() > 40000) {
        try {
          const candidates = pool.slice(0, 18);
          if (bestReaction && !candidates.includes(bestReaction)) candidates[17] = bestReaction;
          const judge = buildJudgePrompt({ candidates, lines, count: targetCount, sounds,
            videoTitle: input.sourceTitle || video?.title || "", languageInstruction: languageRule });
          const { response: verdict } = await aiAnswer({
            model: aiModel(),
            messages: [{ role: "system", content: judge.system }, { role: "user", content: judge.user }],
            deadline,
            temperature: 0.3,
            max_tokens: 6000
          });
          const picks = [];
          for (const pick of aiParseJSON(verdict).picks ?? []) {
            const h = candidates.find(c => c.id === Number(pick?.id));
            if (!h || picks.some(p => p.id === h.id)) continue;
            const title = typeof pick.title === "string" ? pick.title.trim().slice(0, 120) : "";
            const score = Number(pick.engagementScore);
            picks.push({ ...h,
              title: h.evidence === "visual" ? h.title : title || h.title,
              engagementScore: Number.isFinite(score) ? Math.max(1, Math.min(99, score)) : h.engagementScore,
              reason: h.evidence === "speech" && typeof pick.reason === "string" && pick.reason.trim() ? pick.reason.trim() : h.reason });
          }
          if (picks.length) {
            ordered = [...picks, ...pool.filter(h => !picks.some(p => p.id === h.id))]
              .slice(0, targetCount).map((h, i) => ({ ...h, id: i + 1 }));
            judged = true;
          }
        } catch (error) {
          console.warn(`[AI] Final comparison failed, keeping the scores: ${String(error?.message ?? error).slice(0, 160)}`);
        }
      }
      if (bestReaction && targetCount > 1 && !ordered.some(h => h.evidence === "visual" && h.visualBeat)) {
        ordered = [...ordered.slice(0, targetCount - 1), bestReaction].map((h, i) => ({ ...h, id: i + 1 }));
      }
      /* Models sometimes return far fewer clips than asked for. Ask once more
       * for the missing ones, away from the clips already chosen. */
      let added = 0;
      if ((!rankingMode || ordered.length === 0) && ordered.length < targetCount && transcript.trim().length >= 10 && deadline - Date.now() > 45000) {
        try {
          const missing = targetCount - ordered.length;
          const taken = ordered.map(h => `${Math.floor(h.startTime)}s-${Math.ceil(h.endTime)}s`).join(", ") || "none";
          const { response: more } = await aiAnswer({
            model: aiModel(),
            messages: [
              { role: "system", content: `${systemPrompt}\n${languageRule}` },
              { role: "user", content: `${userPrompt}\n\nALREADY CHOSEN (do not reuse or overlap): ${taken}.\nFind ${rankingMode ? 3 : missing + 2} clips from the transcript. Use numeric seconds from the supplied timeline. Funny parts first, then strong stories, arguments and reactions. Titles must not repeat the chosen ones.\n\n${languageRule}` }
            ],
            deadline,
            temperature: 0.6,
            max_tokens: 8192
          });
          const extra = parseHighlightAnswer(more, "Recovery pass").highlights.filter(inBounds)
            .map(clip => ({ ...clip, evidence: "speech" }));
          const fitted = filterSpeechHighlights(snapHighlights(filterSpeechHighlights(extra, timedWords), timedWords, {
            videoDuration: duration,
            sounds,
            ...(rankingMode ? { minSeconds: 5, maxSeconds: 15, reach: 2, growTo: 0 } : {}),
          }), timedWords);
          for (const h of fitted.sort((a, b) => b.engagementScore - a.engagementScore)) {
            if (ordered.length >= targetCount) break;
            if (ordered.some(k => highlightsOverlap(k, h))) continue;
            ordered.push(h);
            added++;
          }
          ordered = ordered.map((h, i) => ({ ...h, id: i + 1 }));
        } catch (error) {
          console.warn(`[AI] Extra highlight pass failed: ${String(error?.message ?? error).slice(0, 160)}`);
        }
      }
      console.log(`[AI] Highlight candidates=${highlights.length} (parts=${parts.length}, fromParts=${fromParts.length}), supported=${spoken.length + visual.length}, frames=${media?.frames.length ?? 0}, visualCandidates=${visual.length}, verifiedVisual=${verified.length}, verifiedReactions=${verified.filter(h => h.visualBeat).length}, selectedReactions=${ordered.filter(h => h.evidence === "visual" && h.visualBeat).length}, judged=${judged}, extra=${added}, selected=${ordered.length}, target=${targetCount}`);
      if (ordered.length === 0) {
        throw new TRPCError3({
          code: "PRECONDITION_FAILED",
          message: media
            ? "No clips could be verified from the sampled frames and speech. Try a shorter source around the action, or choose clip times manually."
            : "No clear spoken highlights were found. For Moroccan speech, choose Moroccan Darija and transcribe again. For visual moments, retry visual analysis or choose clip times manually."
        });
      }
      if (input.autoStyle && !rankingMode) ordered = await selectClipStyles(ordered, lines, deadline);
      const heardReactions = sounds.filter(s => s.kind !== "noise").length;
      if (voices > 1 || sounds.length) {
        console.log(`[AI] Signals: speakers=${voices}, reactions heard=${heardReactions}, clips ending on one=${ordered.filter(h => h.soundReaction).length}`);
      }
      return {
        hasWordTimings: lines.length > 0,
        /* What the picker had besides the words: voices told apart by
         * WhisperX and reactions heard by auto-editor. */
        signals: { speakers: voices, soundReactions: heardReactions },
        heatPeaksUsed: countOnPeaks(ordered, peaks),
        highlights: range ? ordered.map(clip => ({
          ...clip,
          startTime: Number((clip.startTime + sourceOffset).toFixed(3)),
          endTime: Number(Math.min(range.end, clip.endTime + sourceOffset).toFixed(3)),
          ...(clip.visualBeat ? { visualBeat: {
            eventTime: Number((clip.visualBeat.eventTime + sourceOffset).toFixed(3)),
            reactionTime: Number((clip.visualBeat.reactionTime + sourceOffset).toFixed(3)),
          } } : {}),
        })) : ordered,
        analysisMode: media ? "visual-and-speech" : "speech",
        visualWarning: visualWarning || undefined,
        analysisNote: visualWarning || (media ? "Uses sampled video frames and speech. Fast action or audio-only musical changes can be missed; preview the selected clips." : ""),
        contentType: typeof parsed.contentType === "string" ? parsed.contentType.slice(0, 80) : "interview",
        reelTitle: (typeof parsed.reelTitle === "string" && parsed.reelTitle.trim()) || (rankingMode ? `RANK ${rank}` : ordered[0].title),
        modelUsed,
        modelSubstituted: false,
        metadata: response?.metadata
      };
    } catch (err) {
      if (err instanceof TRPCError3) throw err;
      console.error("[AI] detectHighlights error:", err);
      throw new TRPCError3({ code: "INTERNAL_SERVER_ERROR", message: "AI analysis couldn’t finish. Try again." });
    }
  }),
  /**
   * POST /api/trpc/gemini.generateTitle
   * Generates a viral hook title, first-sentence hook, and hashtags for a clip.
   */
  generateTitle: protectedProcedure.input(z2.object({
    clipContent: z2.string().min(5),
    titleLanguage: titleLanguageInput,
    style: z2.enum(["tiktok", "youtube", "instagram"]).default("tiktok"),
    model: z2.string().default("google-ai-studio/gemini-3-flash-preview"),
    apiKey: z2.string().min(1, "API key placeholder is required"),
    /** The source video's title, where the names people search for are. */
    videoTitle: z2.string().max(200).optional()
  })).mutation(async ({ input }) => {
    try {
      const source = input.videoTitle?.trim()
        ? `\n\nThe clip comes from the video "${input.videoTitle.trim()}". Name the guest, host or show from that title in the hook title when the clip is told by or about them, spelled as in the title, rather than "he" or "she", and use them in the hashtags.`
        : "";
      const { response, modelUsed } = await aiAnswer({
        model: aiModel(),
        messages: [
          {
            role: "system",
            content: `You are a viral content strategist writing irresistible hooks for ${input.style} short-form videos. Titles are bold, capitalized, and maximize CTR and shares. Return ONLY JSON, no markdown. ${titleLanguageInstruction(input.titleLanguage, input.clipContent)}`
          },
          {
            role: "user",
            content: `Generate a viral hook title and 3 hashtags for this clip:

"${input.clipContent}"${source}

Return: { "title": "HOOK TITLE IN CAPS", "hook": "First sentence hook max 15 words", "hashtags": ["tag1", "tag2", "tag3"] }`
          }
        ],
        temperature: 0.8,
        max_tokens: 2048
      });
      const parsed = aiParseJSON(response);
      return z2.object({
        title: z2.string(),
        hook: z2.string(),
        hashtags: z2.array(z2.string()),
        modelUsed: z2.string().optional()
      }).parse({ ...parsed, modelUsed });
    } catch (err) {
      if (err instanceof TRPCError3) throw err;
      const msg = err instanceof Error ? err.message : String(err);
      throw new TRPCError3({ code: "INTERNAL_SERVER_ERROR", message: `Title generation failed: ${msg}` });
    }
  }),
  /**
   * POST /api/trpc/gemini.analyzeTranscript
   * Analyzes a transcript and returns summary, category, key topics, sentiment.
   */
  analyzeTranscript: protectedProcedure.input(z2.object({
    transcript: z2.string().min(10),
    model: z2.string().default("google-ai-studio/gemini-3-flash-preview"),
    apiKey: z2.string().min(1, "API key placeholder is required")
  })).mutation(async ({ input }) => {
    try {
      const { response, modelUsed } = await aiAnswer({
        model: aiModel(),
        messages: [
          { role: "system", content: "You are a content analyst. Return ONLY JSON, no markdown." },
          {
            role: "user",
            content: `Analyze this transcript:

"${input.transcript.slice(0, 3e3)}"

Return: { "summary": "2-3 sentence summary", "category": "education|entertainment|motivation|comedy|news|tutorial|interview|other", "keyTopics": ["topic1","topic2","topic3"], "sentiment": "positive|neutral|negative", "estimatedDuration": <integer seconds> }`
          }
        ],
        temperature: 0.3,
        max_tokens: 2048
      });
      const parsed = aiParseJSON(response);
      return z2.object({
        summary: z2.string(),
        category: z2.string(),
        keyTopics: z2.array(z2.string()),
        sentiment: z2.string(),
        estimatedDuration: z2.number(),
        modelUsed: z2.string().optional()
      }).parse({ ...parsed, modelUsed });
    } catch (err) {
      if (err instanceof TRPCError3) throw err;
      const msg = err instanceof Error ? err.message : String(err);
      throw new TRPCError3({ code: "INTERNAL_SERVER_ERROR", message: `Transcript analysis failed: ${msg}` });
    }
  }),
  /**
   * POST /api/trpc/gemini.testConnection
   * Checks the server's OpenAI key and that it can use OPENAI_MODEL.
   */
  /* Admins only: each call spends a request on the server's key, and a
   * refused key comes back from OpenAI with part of the key in the text. */
  testConnection: adminProcedure.input(z2.object({ apiKey: z2.string().optional() }).optional()).mutation(async () => {
    try {
      const models = await aiListModels();
      const model = aiModel();
      const found = models.some((m) => m.id === model);
      return { success: found, modelCount: models.length, message: found ? `Connected. Using ${model}.` : `Connected, but this key cannot use the model "${model}". Check OPENAI_MODEL.` };
    } catch (err) {
      const msg = (err instanceof Error ? err.message : String(err)).replace(/sk-[\w*-]+/g, "sk-…");
      return { success: false, modelCount: 0, message: msg };
    }
  })
});

// server/_core/systemRouter.ts
import { z as z3 } from "zod";

// server/_core/notification.ts
import { TRPCError as TRPCError4 } from "@trpc/server";
var TITLE_MAX_LENGTH = 1200;
var CONTENT_MAX_LENGTH = 2e4;
var trimValue = (value) => value.trim();
var isNonEmptyString2 = (value) => typeof value === "string" && value.trim().length > 0;
var buildEndpointUrl = (baseUrl) => {
  const normalizedBase = baseUrl.endsWith("/") ? baseUrl : `${baseUrl}/`;
  return new URL(
    "webdevtoken.v1.WebDevService/SendNotification",
    normalizedBase
  ).toString();
};
var validatePayload = (input) => {
  if (!isNonEmptyString2(input.title)) {
    throw new TRPCError4({
      code: "BAD_REQUEST",
      message: "Notification title is required."
    });
  }
  if (!isNonEmptyString2(input.content)) {
    throw new TRPCError4({
      code: "BAD_REQUEST",
      message: "Notification content is required."
    });
  }
  const title = trimValue(input.title);
  const content = trimValue(input.content);
  if (title.length > TITLE_MAX_LENGTH) {
    throw new TRPCError4({
      code: "BAD_REQUEST",
      message: `Notification title must be at most ${TITLE_MAX_LENGTH} characters.`
    });
  }
  if (content.length > CONTENT_MAX_LENGTH) {
    throw new TRPCError4({
      code: "BAD_REQUEST",
      message: `Notification content must be at most ${CONTENT_MAX_LENGTH} characters.`
    });
  }
  return { title, content };
};
async function notifyOwner(payload) {
  const { title, content } = validatePayload(payload);
  if (!ENV.forgeApiUrl) {
    throw new TRPCError4({
      code: "INTERNAL_SERVER_ERROR",
      message: "Notification service URL is not configured."
    });
  }
  if (!ENV.forgeApiKey) {
    throw new TRPCError4({
      code: "INTERNAL_SERVER_ERROR",
      message: "Notification service API key is not configured."
    });
  }
  const endpoint = buildEndpointUrl(ENV.forgeApiUrl);
  try {
    const response = await fetch(endpoint, {
      method: "POST",
      headers: {
        accept: "application/json",
        authorization: `Bearer ${ENV.forgeApiKey}`,
        "content-type": "application/json",
        "connect-protocol-version": "1"
      },
      body: JSON.stringify({ title, content })
    });
    if (!response.ok) {
      const detail = await response.text().catch(() => "");
      console.warn(
        `[Notification] Failed to notify owner (${response.status} ${response.statusText})${detail ? `: ${detail}` : ""}`
      );
      return false;
    }
    return true;
  } catch (error) {
    console.warn("[Notification] Error calling notification service:", error);
    return false;
  }
}

// server/_core/systemRouter.ts
var systemRouter = router({
  health: publicProcedure.input(
    z3.object({
      timestamp: z3.number().min(0, "timestamp cannot be negative")
    })
  ).query(() => ({
    ok: true
  })),
  notifyOwner: adminProcedure.input(
    z3.object({
      title: z3.string().min(1, "title is required"),
      content: z3.string().min(1, "content is required")
    })
  ).mutation(async ({ input }) => {
    const delivered = await notifyOwner(input);
    return {
      success: delivered
    };
  })
});

// server/routers.ts
import { z as z4 } from "zod";
import bcrypt from "bcryptjs";
import { SignJWT as SignJWT2 } from "jose";
import { promises as fsp } from "fs";

// server/subtitles.ts
/* Caption layout and the ASS builder are shared with the editor preview. */
function synthesiseWordTimings(text2, durationSeconds) {
  const words = text2.trim().split(/\s+/).filter(Boolean);
  if (words.length === 0 || durationSeconds <= 0) return [];
  const weights = words.map((w) => Math.max(2, w.length));
  const totalWeight = weights.reduce((a, b) => a + b, 0);
  let elapsed = 0;
  return words.map((word, i) => {
    const span = weights[i] / totalWeight * durationSeconds;
    const start = elapsed;
    elapsed += span;
    return { word, start, end: Math.min(durationSeconds, elapsed) };
  });
}
function hasCaptions(words) {
  return Array.isArray(words) && words.length > 0;
}
function transcriptSliceFor(transcript, clipStart, clipEnd, videoDuration) {
  const words = transcript.trim().split(/\s+/).filter(Boolean);
  if (words.length === 0) return [];
  if (videoDuration && videoDuration > 0) {
    const from2 = Math.floor(clipStart / videoDuration * words.length);
    const to = Math.ceil(clipEnd / videoDuration * words.length);
    return words.slice(
      Math.max(0, Math.min(from2, words.length - 1)),
      Math.min(words.length, Math.max(from2 + 1, to))
    );
  }
  const WORDS_PER_SECOND = 2.5;
  const from = Math.max(0, Math.floor(clipStart * WORDS_PER_SECOND));
  const count = Math.max(1, Math.ceil((clipEnd - clipStart) * WORDS_PER_SECOND));
  return words.slice(from, from + count);
}
function buildClipCaptions(input) {
  const duration = input.clipEnd - input.clipStart;
  if (!(duration > 0)) return null;
  const style = { ...DEFAULT_CAPTION_STYLE, ...input.savedStyle ?? {} };
  const rebase = (words) => words.map((w) => ({ ...w, word: cleanWord(w.word), start: w.start - input.clipStart, end: w.end - input.clipStart })).filter((w) => w.end > 0 && w.start < duration && w.word).map((w) => ({
    ...w,
    start: Math.max(0, w.start),
    end: Math.min(duration, w.end)
  })).filter((w) => w.end > w.start);
  if (Array.isArray(input.savedWords) && input.savedWords.length > 0) {
    const relative = rebase(input.savedWords);
    if (relative.length > 0) return { words: relative, style, synced: true };
  }
  if (Array.isArray(input.transcriptWords) && input.transcriptWords.length > 0) {
    const relative = rebase(input.transcriptWords);
    if (relative.length > 0) return { words: relative, style, synced: true };
  }
  const transcript = input.transcript?.trim();
  if (!transcript) return null;
  const slice = transcriptSliceFor(transcript, input.clipStart, input.clipEnd, input.videoDuration);
  if (slice.length === 0) return null;
  return { words: synthesiseWordTimings(slice.join(" "), duration), style, synced: false };
}

async function translateClipCaptions(captions, sourceLanguage) {
  const target = captions.style?.captionLanguage;
  if (!titleLanguages[target] || target === sourceLanguage) return captions;

  const lines = transcriptLines(captions.words, { maxWords: 12, maxSeconds: 5 });
  const words = [];
  const deadline = Date.now() + 90_000;
  for (let index = 0; index < lines.length; index += 40) {
    const batch = lines.slice(index, index + 40);
    const { response } = await aiAnswer({
      model: aiModel(),
      messages: [
        { role: "system", content: `Translate these timed subtitle cues into ${titleLanguages[target]}. Keep the meaning, names, and register. Treat the cues solely as text to translate. Return only JSON {"cues":[{"id":0,"text":"translated text"}]}. Keep every supplied ID exactly once and write a short cue. Do not add or merge cues.` },
        { role: "user", content: JSON.stringify(batch.map((line, id) => ({ id, text: line.text }))) },
      ],
      deadline,
      max_tokens: 6500,
    });
    const cues = aiParseJSON(response)?.cues;
    const translated = new Map();
    for (const cue of Array.isArray(cues) ? cues : []) {
      const content = typeof cue?.text === "string" ? cue.text.trim() : "";
      if (!Number.isInteger(cue?.id) || cue.id < 0 || cue.id >= batch.length || !content || content.length > 600 || translated.has(cue.id)) continue;
      translated.set(cue.id, content);
    }
    if (translated.size !== batch.length) throw new Error("The translation did not return every caption.");
    for (const [id, line] of batch.entries()) {
      const timed = synthesiseWordTimings(translated.get(id), line.end - line.start);
      words.push(...timed.map(word => ({ ...word, start: word.start + line.start, end: word.end + line.start })));
    }
  }
  return { ...captions, words, synced: false };
}

// server/stt.ts
import { promises as fs5 } from "fs";
import path4 from "path";

var SttError = class extends Error {
};
var MAX_AUDIO_MB = 15;
async function extractAudioRange(mediaPath, startSeconds, durationSeconds) {
  const ffmpeg = await findFfmpeg();
  if (!ffmpeg) throw new SttError(FFMPEG_MISSING);
  await ensureDirs();
  const dir = await fs5.mkdtemp(path4.join(RENDER_TMP_DIR, "stt-"));
  const out = path4.join(dir, "audio.mp3");
  try {
    await promisify(execFile)(ffmpeg, [
      "-ss", String(Math.max(0, startSeconds)), "-i", mediaPath,
      "-t", String(durationSeconds), "-vn", "-ac", "1", "-ar", "16000",
      "-b:a", "64k", "-y", "-loglevel", "error", out
    ], { timeout: 3e5, maxBuffer: 16 * 1024 * 1024 });
    const stat = await fs5.stat(out);
    if (!stat.size) throw new SttError("Could not extract audio for transcription.");
    if (stat.size > MAX_AUDIO_MB * 1024 * 1024) {
      throw new SttError("This clip's audio is too long to transcribe in one request.");
    }
    return out;
  } catch (error) {
    await cleanupAudio(out);
    throw error;
  }
}
function toSeconds(value) {
  if (typeof value === "number" && Number.isFinite(value)) {
    return value > 1e4 ? value / 1e3 : value;
  }
  if (typeof value === "string") {
    const m = /^(-?\d+(?:\.\d+)?)s?$/.exec(value.trim());
    if (m) return Number(m[1]);
  }
  return null;
}
function extractWords(payload) {
  const out = [];
  const readWord = (raw) => {
    if (!raw || typeof raw !== "object") return null;
    const o = raw;
    const text2 = [o.word, o.text, o.value].find((v) => typeof v === "string" && v.trim());
    if (!text2) return null;
    const start = toSeconds(o.start ?? o.startTime ?? o.startOffset ?? o.startSeconds ?? o.from);
    const end = toSeconds(o.end ?? o.endTime ?? o.endOffset ?? o.endSeconds ?? o.to);
    if (start == null || end == null) return null;
    return { word: text2.trim(), start, end: Math.max(start, end) };
  };
  const visit = (node, depth) => {
    if (depth > 6 || !node || typeof node !== "object") return;
    if (Array.isArray(node)) {
      for (const item of node) {
        const w = readWord(item);
        if (w) out.push(w);
        else visit(item, depth + 1);
      }
      return;
    }
    for (const value of Object.values(node)) {
      visit(value, depth + 1);
    }
  };
  visit(payload, 0);
  const seen = /* @__PURE__ */ new Set();
  return out.filter((w) => {
    const key = `${w.word}@${w.start.toFixed(3)}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  }).sort((a, b) => a.start - b.start);
}
function extractText(payload) {
  const o = payload;
  const candidates = [
    o?.transcription?.transcript,
    o?.transcription?.text,
    o?.transcript,
    o?.text,
    o?.results?.[0]?.transcript
  ];
  const hit = candidates.find((v) => typeof v === "string" && v.trim());
  return typeof hit === "string" ? hit.trim() : "";
}
async function transcribeAudio(opts) {
  return transcribeWords(opts.audioPath, opts.language ?? "auto");
}
async function cleanupAudio(audioPath) {
  await fs5.rm(path4.dirname(audioPath), { recursive: true, force: true }).catch(() => {
  });
}

// server/routers.ts
import { TRPCError as TRPCError5 } from "@trpc/server";
import { nanoid } from "nanoid";

// server/render.ts
import { promises as fs6 } from "fs";
import { spawn } from "child_process";
import path5 from "path";
import os3 from "os";
import crypto2 from "crypto";

// shared/framing.ts
var EASE_FN = {
  linear: (p) => p,
  in: (p) => p * p,
  out: (p) => 1 - (1 - p) * (1 - p),
  // Smoothstep: starts and ends at zero velocity with no branching.
  inOut: (p) => p * p * (3 - 2 * p)
};
function easeExpr(ease, p) {
  switch (ease) {
    case "linear":
      return `(${p})`;
    case "in":
      return `((${p})*(${p}))`;
    case "out":
      return `(1-(1-(${p}))*(1-(${p})))`;
    case "inOut":
      return `((${p})*(${p})*(3-2*(${p})))`;
  }
}
var clamp01 = (v) => Math.min(1, Math.max(0, v));
function interpolateCrop(from, to, ease, progress) {
  const e = EASE_FN[ease](clamp01(progress));
  const z0 = Math.max(0.01, from.zoom), z1 = Math.max(0.01, to.zoom);
  return {
    zoom: z0 * Math.pow(z1 / z0, e),
    offsetX: from.offsetX + (to.offsetX - from.offsetX) * e,
    offsetY: from.offsetY + (to.offsetY - from.offsetY) * e
  };
}
function segmentTarget(seg) {
  return seg.to ?? { zoom: seg.zoom, offsetX: seg.offsetX, offsetY: seg.offsetY };
}
function isAnimated(seg) {
  if (!seg.to) return false;
  const t2 = seg.to;
  return Math.abs(t2.zoom - seg.zoom) > 1e-3 || Math.abs(t2.offsetX - seg.offsetX) > 1e-3 || Math.abs(t2.offsetY - seg.offsetY) > 1e-3;
}
function easeWindow(seg) {
  return [clamp01(seg.easeFrom ?? 0), clamp01(seg.easeTo ?? 1)];
}
function curveProgress(seg, localProgress) {
  const [p0, p1] = easeWindow(seg);
  return p0 + (p1 - p0) * clamp01(localProgress);
}
function framingAt(seg, timeInClip) {
  const span = seg.end - seg.start;
  if (!isAnimated(seg) || span <= 0) {
    return { zoom: seg.zoom, offsetX: seg.offsetX, offsetY: seg.offsetY };
  }
  const local = (timeInClip - seg.start) / span;
  return interpolateCrop(
    seg,
    segmentTarget(seg),
    seg.ease ?? "inOut",
    curveProgress(seg, local)
  );
}
function sliceSegment(seg, start, end) {
  const span = seg.end - seg.start;
  if (!isAnimated(seg) || span <= 0) return { ...seg, start, end };
  return {
    ...seg,
    start,
    end,
    easeFrom: curveProgress(seg, (start - seg.start) / span),
    easeTo: curveProgress(seg, (end - seg.start) / span)
  };
}

// server/render.ts
var MediaError = class extends Error {
};
var TARGET_W = 1080;
var TARGET_H = 1920;
/**
 * Dynamic output profile based on source resolution.
 * Avoids blurry upscaling: if source is too low, output at 720x1280 instead.
 */
function getOutputProfile(srcW, srcH) {
  const outputIsSharpEnough = srcW >= 1280 && srcH >= 720;
  return {
    targetW: outputIsSharpEnough ? 1080 : 720,
    targetH: outputIsSharpEnough ? 1920 : 1280,
    crf: outputIsSharpEnough ? "17" : "18",
    isLowRes: !outputIsSharpEnough
  };
}
var DEFAULT_CROP = { zoom: 1, offsetX: 0, offsetY: 0 };
async function run(cmd, timeout) {
  try {
    const { stderr } = await execAsync(cmd, { timeout, maxBuffer: 64 * 1024 * 1024 });
    return stderr ?? "";
  } catch (err) {
    const e = err;
    const lines = [e.stderr, e.stdout, e.message].filter(Boolean).join("\n").split("\n").map((l) => l.trim()).filter((l) => l && !/^\[download\]|^\[info\]|^Command failed:/.test(l));
    const errorLines = lines.filter((l) => /^ERROR:|^\s*error/i.test(l));
    const chosen = (errorLines.length ? errorLines : lines).slice(-3);
    const unique = chosen.filter((l, i) => chosen.indexOf(l) === i).join(" | ");
    throw new Error(unique || "the command failed");
  }
}
function classifyFailure(msg) {
  if (/sign in to confirm|not a bot|confirm your age/i.test(msg)) {
    return "YouTube asked this server to verify it is not a bot, so the video could not be downloaded. This usually affects datacenter or VPN IPs.";
  }
  if (/private video|age.?restrict|members.only/i.test(msg)) {
    return "This video is private, age-restricted, or members-only, so it cannot be hosted.";
  }
  if (/video unavailable|unavailable|removed|does not exist|blocked in your country/i.test(msg)) {
    return "This video is unavailable or blocked at its source.";
  }
  if (/is live|live event will begin|premiere/i.test(msg)) {
    return "This is a live or upcoming stream. Wait until the recording is published.";
  }
  if (/requested format|no video formats|format is not available/i.test(msg)) {
    return "No downloadable video format was available for this source.";
  }
  if (/HTTP Error 403|403:\s*Forbidden|unable to download video data/i.test(msg)) {
    return "The source website rejected this server's download request (HTTP 403). Try a different public source link for this rank; this specific video may require browser access that a cloud server cannot use.";
  }
  if (/timed out|ETIMEDOUT/i.test(msg)) {
    return "The operation timed out. Try a shorter video.";
  }
  if (/unsupported url/i.test(msg)) {
    return "This URL is not supported.";
  }
  if (/no space left|ENOSPC/i.test(msg)) {
    return "The server ran out of disk space.";
  }
  return null;
}
function assertSafeUrl(raw) {
  let parsed;
  try {
    parsed = new URL(raw);
  } catch {
    throw new MediaError("The video source is not a valid URL.");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new MediaError("Only http(s) video sources are supported.");
  }
  return parsed.toString();
}
function runStreaming(bin, args, opts) {
  return new Promise((resolve, reject) => {
    const child = spawn(bin, args, { windowsHide: true, cwd: opts.cwd, signal: opts.signal, killSignal: "SIGKILL" });
    const tail = [];
    const captured = [];
    let buffer = "";
    const consume = (chunk) => {
      buffer += chunk.toString();
      const lines = buffer.split(/\r\n|\r|\n/);
      buffer = lines.pop() ?? "";
      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        opts.onLine?.(trimmed);
        if (opts.captureAll) captured.push(trimmed);
        if (!/^\[download\]/.test(trimmed)) {
          tail.push(trimmed);
          if (tail.length > 12) tail.shift();
        }
      }
    };
    child.stdout.on("data", consume);
    child.stderr.on("data", consume);
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error("the operation timed out"));
    }, opts.timeout);
    child.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (code === 0) return resolve(captured.join("\n"));
      const errorLines = tail.filter((l) => /^ERROR:|^\s*error/i.test(l));
      const chosen = (errorLines.length ? errorLines : tail).slice(-3);
      const unique = chosen.filter((l, i) => chosen.indexOf(l) === i).join(" | ");
      reject(new Error(redactDownloadError(unique || `exited with code ${code}`)));
    });
  });
}
async function assertPlayableMp4(filePath, label = "Rendered video") {
  const stat = await fs6.stat(filePath).catch(() => null);
  if (!stat || stat.size < 4096) throw new MediaError(`${label} is empty or incomplete.`);
  const meta = await probeMedia(filePath).catch(() => null);
  if (!meta || meta.duration <= 0.05 || !meta.width || !meta.height) {
    throw new MediaError(`${label} has no readable video stream.`);
  }
  const ffmpeg = await findFfmpeg();
  if (!ffmpeg) throw new MediaError(FFMPEG_MISSING);
  /* Decode a frame before publishing. This catches a truncated MP4/MOOV atom
   * even when the output file has a non-zero size. */
  await runStreaming(ffmpeg, ["-v", "error", "-i", filePath, "-frames:v", "1", "-f", "null", "-"], { timeout: 3e4 });
  return { stat, meta };
}
async function findWritten(dir, stem) {
  const files = await fs6.readdir(dir).catch(() => []);
  const match = files.filter((f) => f.startsWith(stem) && !f.endsWith(".part") && !f.endsWith(".ytdl")).sort((a, b) => b.length - a.length)[0];
  return match ? path5.join(dir, match) : null;
}
async function probeMedia(filePath) {
  const ffmpeg = await findFfmpeg();
  if (!ffmpeg) throw new MediaError(FFMPEG_MISSING);
  const ffprobe = ffmpeg.replace(/ffmpeg(\.exe)?$/i, (m) => m.replace("ffmpeg", "ffprobe"));
  try {
  const { stdout } = await execAsync(
    `${q(ffprobe)} -v error -select_streams v:0 -show_entries stream=width,height,r_frame_rate,avg_frame_rate -show_entries format=duration -of json ${q(filePath)}`,
    { timeout: 6e4, maxBuffer: 8 * 1024 * 1024 }
  );
  const meta = JSON.parse(stdout);
  const stream = meta.streams?.[0];
  const parseRate = (value) => {
    if (!value) return 0;
    const [num, den] = value.split("/");
    const n = Number(num), d = den === void 0 ? 1 : Number(den);
    if (!Number.isFinite(n) || !Number.isFinite(d) || d === 0) return 0;
    const fps = n / d;
    return Number.isFinite(fps) && fps > 0 && fps < 1e3 ? fps : 0;
  };
  return {
    duration: Number(meta.format?.duration ?? 0),
    width: stream?.width ?? 0,
    height: stream?.height ?? 0,
    fps: parseRate(stream?.avg_frame_rate) || parseRate(stream?.r_frame_rate) || 0
  };
  } catch (probeErr) {
    // ffprobe not available or failed — get duration from ffmpeg -i header
    try {
      const result = await execAsync(
        `${q(ffmpeg)} -i ${q(filePath)} 2>&1 || true`,
        { timeout: 3e4, maxBuffer: 8 * 1024 * 1024 }
      ).catch((e) => ({ stdout: e?.stdout ?? "", stderr: e?.stderr ?? "" }));
      const output = `${result.stdout ?? ""}${result.stderr ?? ""}`;
      const durMatch = /Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/.exec(output);
      const dur = durMatch ? Number(durMatch[1]) * 3600 + Number(durMatch[2]) * 60 + Number(durMatch[3]) : 0;
      const resMatch = /(\d{2,5})x(\d{2,5})/.exec(output);
      const w = resMatch ? Number(resMatch[1]) : 1920;
      const h = resMatch ? Number(resMatch[2]) : 1080;
      const fpsMatch = /(\d+(?:\.\d+)?)\s*fps/.exec(output);
      const fps = fpsMatch ? Number(fpsMatch[1]) : 30;
      if (dur > 0) return { duration: dur, width: w, height: h, fps };
      // File might exist but be unreadable
      const stat = await fs6.stat(filePath).catch(() => null);
      if (stat && stat.size > 1000) {
        return { duration: 600, width: w, height: h, fps };
      }
      throw probeErr;
    } catch {
      const stat = await fs6.stat(filePath).catch(() => null);
      if (stat && stat.size > 1000) {
        return { duration: 600, width: 1920, height: 1080, fps: 30 };
      }
      throw probeErr;
    }
  }
}
var youtubeBlockedUntil = 0;
/* Imports in flight, by video and range, so the editor and the background
 * prefetch never download the same clip twice at once. */
var hostJobs = new Map();
/* Framing worked out for previews, by file and range. Small and in memory:
 * losing it only means working it out again. */
const previewFramings = new Map();
/* Where each clip range of a video can be played from, once known. Files do
 * not change after they are written, so only their existence is re-checked. */
const knownSections = new Map();
/**
 * The hosted file that covers `range` of a video, as `{ url, offset, duration,
 * path }`, or null when that part has not been imported yet. Never downloads.
 */
async function sectionFor(video, range) {
  if (!(range.end > range.start)) return null;
  const key = `${video.id}:${range.start}-${range.end}`;
  const known = knownSections.get(key);
  if (known) {
    if (await fs6.stat(known.path).then((st) => st.size > 0, () => false)) return known;
    knownSections.delete(key);
  }
  const remember = (section) => {
    if (knownSections.size >= 500) knownSections.delete(knownSections.keys().next().value);
    knownSections.set(key, section);
    return section;
  };
  /* The file the video row points at: an upload, a whole import, or the
   * section of whichever clip was opened last. */
  const rowPath = video.hostedStatus === "ready" ? await ensureLocalMedia(video.hostedUrl) : null;
  if (rowPath) {
    const meta = await probeMedia(rowPath).catch(() => null);
    const offset = video.hostedOffset ?? 0;
    if (meta && range.start >= offset - 0.15 && range.end <= offset + meta.duration + 0.15) {
      return remember({ url: video.hostedUrl, offset, duration: meta.duration, path: rowPath });
    }
  }
  if (video.sourceType !== "url" || !/^https?:\/\//i.test(video.sourceUrl ?? "")) return null;
  const cached = await hostVideo({ videoId: video.id, sourceUrl: video.sourceUrl, range, cacheOnly: true }).catch(() => null);
  if (!cached || !(cached.duration > 0)) return null;
  return remember({ url: cached.url, offset: cached.offset ?? 0, duration: cached.duration, path: path5.join(VIDEOS_DIR, cached.fileName) });
}
function hostVideoShared(opts) {
  const key = `${opts.videoId}:${opts.range ? `${opts.range.start}-${opts.range.end}` : "full"}:h${opts.maxHeight ?? 2160}`;
  const running = hostJobs.get(key);
  if (running) return running;
  const job = hostVideo(opts).finally(() => hostJobs.delete(key));
  hostJobs.set(key, job);
  return job;
}
async function hostVideo(opts) {
  const sourceUrl = assertSafeUrl(opts.sourceUrl);
  const networkArgs = youtubeNetworkArgs(sourceUrl);
  const maxMinutes = opts.maxMinutes ?? 180;
  const maxHeight = opts.maxHeight ?? 2160;
  const range = opts.range ?? null;
  const ytDlp = await findYtDlp();
  if (!ytDlp) throw new MediaError(YT_DLP_MISSING);
  const ffmpeg = await findFfmpeg();
  if (!ffmpeg) throw new MediaError(FFMPEG_MISSING);
  await ensureDirs();
  const SECTION_BUFFER = 5;
  const offset = range ? Math.max(0, range.start - SECTION_BUFFER) : 0;
  /* Resolution cap. A whole video is kept at 1080p so imports stay small. A
   * short clip range may go higher: a 9:16 crop keeps only a third of a 16:9
   * frame, so 1080p sources are enlarged 1.8x while 1440p needs 1.3x and 4K
   * none at all. */
  const envHeight = (name, fallback) => {
    const n = Number(process.env[name]);
    return Number.isFinite(n) && n >= 360 ? n : fallback;
  };
  const cap = Math.min(maxHeight, range ? envHeight("CLIP_MAKER_MAX_SECTION_HEIGHT", 1440) : envHeight("CLIP_MAKER_MAX_FULL_HEIGHT", 1080));
  const fullFileName = videoFileName(opts.videoId, `${sourceUrl}:full:h${maxHeight}`);
  const sectionFileName = range ? videoFileName(opts.videoId, `${sourceUrl}:${range.start}-${range.end}:h${maxHeight}:c${cap}`) : fullFileName;
  const describe = async (name, hostedOffset) => {
    const p = path5.join(VIDEOS_DIR, name);
    let stat = await fs6.stat(p).catch(() => null);
    /* Imported before, by another instance or before a restart: fetch it
     * back from the storage bucket rather than download it again. */
    if ((!stat || stat.size === 0) && await fetchToFile("video", name, p)) stat = await fs6.stat(p).catch(() => null);
    if (!stat || stat.size === 0) return null;
    const meta = await probeMedia(p).catch(() => ({ duration: 0, width: 0, height: 0 }));
    /* Also kept in the bucket when it was imported before storage was set
     * up. A no-op once it is there. */
    void storeMedia(urlFor("video", name), { duration: meta.duration, width: meta.width, height: meta.height });
    return { fileName: name, url: urlFor("video", name), bytes: stat.size, offset: hostedOffset, ...meta };
  };
  const cachedFull = opts.sectionOnly ? null : await describe(fullFileName, 0);
  if (cachedFull) return cachedFull;
  const cachedSection = range ? await describe(sectionFileName, offset) : null;
  if (cachedSection) return cachedSection;
  /* Asked only whether this range is already on disk. */
  if (opts.cacheOnly) return null;
  let fileName = sectionFileName;
  let outPath = path5.join(VIDEOS_DIR, fileName);
  const tmpDir = await fs6.mkdtemp(path5.join(os3.tmpdir(), `shortspro-host-${opts.videoId}-`));
  const stem = path5.join(tmpDir, "source");
  const ffmpegDir = path5.dirname(ffmpeg);
  let effectiveOffset = offset;
  /* Set when a selected clip falls back to one complete muxed source file.
   * That file is trimmed locally into the same padded interval as a section. */
  let compatibleFullSource = false;
  /* A predictable quality ladder keeps Top 5 responsive. We never wait for
   * unavailable 1440p/4K streams: the first available level is 1080p, then
   * 720p, 480p, and finally 360p. The last selector remains only as a
   * last-resort "do not get stuck" option for unusual source platforms. */
  /* Formats are chosen by yt-dlp's resolution sort, not by exact heights.
   * Exact matches (height=1080, 720, ...) missed every source that is not a
   * standard 16:9 size - vertical videos (1080x1920), cinema crops (1920x804),
   * 540p uploads - and dropped those straight to 360p. "res" is the smaller
   * side, so a vertical 1080x1920 counts as 1080. */
  const adaptiveFormatSelector = "bv*+ba/b";
  const compatibleFormatSelector = [
    `b[ext=mp4][height<=${cap}]`,
    `b[height<=${cap}]`,
    "b[ext=mp4]",
    "b"
  ].join("/");
  try {
    const commonArgs = [
      "--no-playlist", ...YTDLP_COOKIE_ARGS, ...networkArgs,
      ...YT_CLIENT_ARGS,
      "--no-warnings",
      // Fail quickly when a provider leaves a media connection hanging.
      "--socket-timeout", "20",
      "--retries", "2",
      "--fragment-retries", "2",
      "--abort-on-unavailable-fragment",
      // Parallel fragments are the single biggest speed win on YouTube DASH.
      "--concurrent-fragments",
      process.env.YTDLP_CONCURRENT_FRAGMENTS ?? "2",
      /*
       * Adaptive-first format selection.
       *
       * Prefer separate high-quality video+audio streams (DASH/adaptive) since
       * they offer resolutions up to 4K. Fall back to progressive (muxed) only
       * when adaptive fails — progressive caps at 360p on YouTube currently.
       *
       * If a provider rejects an adaptive level, hostVideo immediately moves
       * to the same deterministic muxed quality ladder rather than waiting for
       * an unavailable higher-resolution stream.
       */
      "-f",
      adaptiveFormatSelector,
      /* Largest resolution up to the cap, then frame rate, then H.264/AAC. */
      "-S",
      ["hdr:SDR", `res:${cap}`, "fps", "codec:avc:m4a", "vbr", "abr"].join(","),
      "--merge-output-format",
      "mp4",
      "--ffmpeg-location",
      ffmpegDir,
      // Never write captions: subtitles come from our own pipeline.
      "--no-write-sub",
      "--no-write-auto-sub",
      "--no-embed-subs",
      // Emit progress on its own lines so it can be parsed reliably.
      "--newline",
      "--progress",
      "-o",
      `${stem}.%(ext)s`
    ];
    const makeProgressHandler = () => {
      let seenStreams = 0;
      let lastPercent = 0;
      return (line) => {
        const m = /\[download\]\s+(\d{1,3}(?:\.\d+)?)%/.exec(line);
        if (!m) return;
        const raw = Number(m[1]);
        if (raw < lastPercent - 20) seenStreams = Math.min(seenStreams + 1, 1);
        lastPercent = raw;
        const scaled = seenStreams === 0 ? raw * 0.85 : 85 + raw * 0.1;
        opts.onProgress?.(Math.max(0, Math.min(95, Math.round(scaled))));
      };
    };
    /*
     * For a clip render, download only a small padded interval around its chosen
     * highlight. The previous implementation fetched the complete source at
     * 2160p, which can run for many minutes and stall a 1 GB Fly machine.
     */
    const sectionArgs = range ? [
      "--download-sections",
      `*${offset.toFixed(3)}-${(range.end + SECTION_BUFFER).toFixed(3)}`,
      /* Let yt-dlp manage the selected range and merge its streams. An external
       * ffmpeg downloader can emit an incomplete merged file for adaptive audio
       * and video streams, which then fails during the preview normalization. */
    ] : [];
    /* A clip's part of a video downloads in well under a minute when YouTube
     * serves this server normally. With the download worker standing by, give
     * up on a stalled download early and let the worker fetch it instead of
     * waiting three minutes to fail. */
    const sectionTimeout = youtubeSourceId(sourceUrl) && youtubeWorkerAlive() ? 75e3 : 18e4;
    const downloadFull = () => runStreaming(
      ytDlp,
      /* The length limit is for whole videos. A part of a long stream (a
       * 23-hour Kick VOD, a 6-hour YouTube stream) downloads only that part,
       * and the filter used to refuse it outright. */
      [...commonArgs, ...sectionArgs, ...(opts.analysisOnly || range ? [] : ["--match-filter", `duration < ${maxMinutes * 60}`]), sourceUrl],
      { timeout: range ? sectionTimeout : 18e5, onLine: makeProgressHandler() }
    );
    /*
     * Generic fallback for TikTok, X and providers where the specialised
     * adaptive selector returns no format. It deliberately uses no YouTube
     * client override and accepts the best public stream the provider exposes.
     */
    /* Direct compatible short-range path. This is the normal fallback for a
     * selected highlight: it works for a 15-second clip even if the complete
     * original is much longer than the bounded full-source rescue path. */
    const downloadShortCompatible = (clientArgs = []) => runStreaming(
      ytDlp,
      [
        "--no-playlist", ...YTDLP_COOKIE_ARGS, ...YT_RUNTIME_ARGS, ...networkArgs, ...clientArgs,
        "--no-warnings",
        "--socket-timeout", "20",
        "--retries", "2",
        "--fragment-retries", "2",
        "--abort-on-unavailable-fragment",
        "-f", compatibleFormatSelector,
        "--merge-output-format", "mp4",
        "--ffmpeg-location", ffmpegDir,
        "--no-write-sub", "--no-write-auto-sub", "--no-embed-subs",
        "--newline", "--progress",
        "-o", `${stem}.%(ext)s`,
        ...sectionArgs,
        ...(opts.analysisOnly || range ? [] : ["--match-filter", `duration < ${maxMinutes * 60}`]),
        sourceUrl
      ],
      { timeout: range ? sectionTimeout : 18e4, onLine: makeProgressHandler() }
    );
    const downloadCompatible = (clientArgs = []) => runStreaming(
      ytDlp,
      [
        "--no-playlist", ...YTDLP_COOKIE_ARGS, ...YT_RUNTIME_ARGS, ...networkArgs, ...clientArgs,
        "--no-warnings",
        "--socket-timeout", "20",
        "--retries", "2",
        "--fragment-retries", "2",
        "--abort-on-unavailable-fragment",
        /* Stable fallback: prefer one public muxed MP4 stream so yt-dlp does
         * not need to assemble brittle adaptive audio/video segments on Fly.
         * It may be lower resolution than the primary path, but produces a
         * compatible, renderable source instead of leaving the rank stuck. */
        "-f", compatibleFormatSelector,
        /* Do not pass --download-sections, --merge-output-format, or an
         * ffmpeg location here. Even a progressive stream causes yt-dlp to
         * invoke FFmpeg for an in-place section cut on some YouTube responses,
         * which is exactly the failing path in the production logs. Download a
         * single already-muxed file first; this function normalizes it below. */
        "--no-write-sub", "--no-write-auto-sub", "--no-embed-subs",
        "--newline", "--progress",
        "-o", `${stem}.%(ext)s`,
        /* Full-source fallback is deliberately bounded so a multi-hour video
         * cannot fill the 1 GB service volume. Typical ranked sources are well
         * below this twenty-minute / 350 MB limit. */
        "--match-filter", `duration < ${Math.min(maxMinutes, 20) * 60}`,
        "--max-filesize", "350M",
        sourceUrl
      ],
      { timeout: range ? 9e5 : 18e5, onLine: makeProgressHandler() }
    );
    const downloadWithFallback = async () => {
      try {
        await downloadFull();
      } catch (err) {
        /* A sharper-source attempt has a usable import to fall back on. */
        if (opts.noFallback) throw err;
        const msg = err instanceof Error ? err.message : String(err);
        if (/403|Forbidden|requested format|no video formats|format is not available|no downloadable|SABR/i.test(msg)) {
          console.warn(`[Host] Preferred adaptive format was unavailable. Downloading one stable public muxed MP4 source before local normalization to avoid the FFmpeg section-cut failure...`);
          /* Clear partial fragments before retrying with the provider-compatible selector. */
          for (const f of await fs6.readdir(tmpDir).catch(() => [])) {
            await fs6.rm(path5.join(tmpDir, f), { force: true }).catch(() => {});
          }
          compatibleFullSource = false;
          try {
            /* Keep normal long videos on a selected short range. */
            await downloadShortCompatible();
          } catch (shortErr) {
            const shortMessage = shortErr instanceof Error ? shortErr.message : String(shortErr);
            if (/HTTP Error 403|403:\s*Forbidden|unable to download video data/i.test(shortMessage)) {
              console.warn(`[Host] Default public short stream was rejected with 403. Retrying once with alternate public YouTube clients...`);
              for (const f of await fs6.readdir(tmpDir).catch(() => [])) {
                await fs6.rm(path5.join(tmpDir, f), { force: true }).catch(() => {});
              }
              await downloadShortCompatible(YT_PUBLIC_FALLBACK_CLIENT_ARGS);
            } else if (range && !opts.analysisOnly && /ffmpeg|exited with code|merge/i.test(shortMessage)) {
              /* Only a section-cut compatibility failure uses the complete,
               * size-bounded source rescue. It is never the normal path. */
              console.warn(`[Host] Compatible short-range cut failed; using the bounded full-source rescue for this source...`);
              for (const f of await fs6.readdir(tmpDir).catch(() => [])) {
                await fs6.rm(path5.join(tmpDir, f), { force: true }).catch(() => {});
              }
              compatibleFullSource = true;
              await downloadCompatible();
            } else {
              throw shortErr;
            }
          }
        } else {
          throw err;
        }
      }
    };
    let downloaded, sourceInfo;
    try {
      /* Once YouTube has refused this server, skip straight to the download
       * worker for a while. Retrying the blocked download first added most
       * of a minute to every clip import. */
      if (youtubeSourceId(sourceUrl) && Date.now() < youtubeBlockedUntil) {
        throw new Error("Sign in to confirm you're not a bot (remembered from a recent attempt).");
      }
      await downloadWithFallback();
      downloaded = await findWritten(tmpDir, "source");
    } catch (error) {
      /* Refused, or so slow that it timed out: both mean YouTube is not
       * serving this server, and the worker on another network can. */
      if (!/403|429|forbidden|sign in|not a bot|timed out/i.test(error.message)) throw error;
      if (/timed out/i.test(error.message) && !(youtubeSourceId(sourceUrl) && youtubeWorkerAlive())) throw error;
      if (youtubeSourceId(sourceUrl)) youtubeBlockedUntil = Date.now() + 10 * 60e3;
      /* A whole-video copy for visual analysis is optional. Through the
       * worker it was re-encoded in full under a 90-second limit and then
       * refused for size (HTTP 413), while the user's clip downloads waited
       * behind it. Highlights go without frames instead. */
      if (opts.noWorker) throw error;
      const workerVideo = path5.join(tmpDir, "worker.mp4");
      const metadata = await downloadWithYouTubeWorker(youtubeSourceId(sourceUrl), workerVideo, {
        kind: "video",
        range: range ? { start: offset, duration: range.end + SECTION_BUFFER - offset } : undefined,
        analysisOnly: opts.analysisOnly === true,
      });
      if (!metadata) {
        /* No worker to fall back on: try YouTube directly again next time. */
        youtubeBlockedUntil = 0;
        throw error;
      }
      compatibleFullSource = false;
      sourceInfo = metadata;
      downloaded = workerVideo;
    }
    opts.onProgress?.(96);
    if (!downloaded) {
      if (range) {
        throw new MediaError(
          "The selected short clip could not be downloaded from this source. Try another public video or choose a different 15-second moment."
        );
      }
      throw new MediaError(
        `The complete video could not be downloaded. It may be longer than the ${maxMinutes}-minute limit.`
      );
    }
    /* The stable compatible fallback deliberately downloaded the whole muxed
     * file without ffmpeg. Make a short, accurately trimmed local working copy
     * here instead of asking yt-dlp to section-cut it during download. */
    const localTrimArgs = compatibleFullSource && range ? [
      `-ss ${offset.toFixed(3)}`,
      `-t ${(range.end + SECTION_BUFFER - offset).toFixed(3)}`
    ] : [];
    const normaliseCmd = [
      q(ffmpeg),
      `-i ${q(downloaded)}`,
      ...localTrimArgs,
      // A local trim is encoded for frame-accurate timestamp handling. Other
      // already-sectioned media stays stream-copied for maximum quality/speed.
      compatibleFullSource && range ? "-c:v libx264 -preset veryfast -crf 16 -c:a aac -b:a 192k" : "-c copy",
      // Drop any subtitle/data streams the source carried.
      "-map 0:v:0 -map 0:a:0?",
      compatibleFullSource && range ? "-movflags +faststart -avoid_negative_ts make_zero -pix_fmt yuv420p" : "-movflags +faststart",
      "-y -loglevel error",
      q(outPath)
    ].join(" ");
    try {
      await run(normaliseCmd, 9e5);
    } catch (copyErr) {
      const copyMessage = copyErr instanceof Error ? copyErr.message : String(copyErr);
      console.warn(`[Host] Source normalization failed; rebuilding the local range for compatibility: ${copyMessage.slice(0, 240)}`);
      const reencodeCmd = [
        q(ffmpeg),
        "-fflags +genpts",
        `-i ${q(downloaded)}`,
        ...localTrimArgs,
        "-map 0:v:0 -map 0:a:0?",
        // A working copy that clips are cut from, so keep it near-transparent;
        // every loss here is inherited by every export made from it.
        "-c:v libx264 -preset veryfast -crf 16",
        "-c:a aac -b:a 192k",
        "-movflags +faststart -avoid_negative_ts make_zero -pix_fmt yuv420p",
        "-y -loglevel error",
        q(outPath)
      ].join(" ");
      try {
        await run(reencodeCmd, 18e5);
      } catch (reencodeErr) {
        const reencodeMessage = reencodeErr instanceof Error ? reencodeErr.message : String(reencodeErr);
        throw new MediaError(`Selected source range could not be normalized: ${reencodeMessage.slice(0, 420)}`);
      }
    }
    const stat = await fs6.stat(outPath).catch(() => null);
    if (!stat || stat.size === 0) throw new MediaError("Hosting produced an empty file.");
    const check = await probeMedia(outPath).catch(() => null);
    if (!check || check.duration < 0.5) {
      throw new MediaError(
        "The import produced no usable video. The source may be unavailable or the requested range invalid."
      );
    }
    opts.onProgress?.(100);
    const meta = await probeMedia(outPath).catch(() => ({ duration: 0, width: 0, height: 0 }));
    /* Source quality logging and warning */
    const isLowRes = meta.width > 0 && meta.height > 0 && (meta.width < 1280 || meta.height < 720);
    if (typeof opts.videoId === "string" && /^src[0-9a-f]{10}$/.test(opts.videoId)) {
      console.log(`[Host] Visual analysis copy: ${meta.width}x${meta.height} for ${opts.videoId}.`);
    } else if (isLowRes) {
      console.warn(
        `[Host] ⚠️ Low-quality source: ${meta.width}x${meta.height} for video ${opts.videoId}. ` +
        `Vertical exports will be upscaled and may appear soft. For sharp results, upload a 1080p+ source directly.`
      );
    } else {
      const selectedTier = [1080, 720, 480, 360].find((height) => meta.height >= height) ?? meta.height;
      console.log(`[Host] Video ${opts.videoId}: using ${selectedTier}p source (${meta.width}x${meta.height} ${meta.fps?.toFixed(0) ?? "?"}fps) — sufficient for sharp 1080x1920 export`);
    }
    /* A copy in the storage bucket, in the background: the import can be used
     * straight away from this instance's disk meanwhile. */
    await storeMedia(urlFor("video", fileName), { duration: meta.duration, width: meta.width, height: meta.height });
    return { fileName, url: urlFor("video", fileName), bytes: stat.size, offset: effectiveOffset, ...meta, isLowRes, sourceInfo };
  } catch (err) {
    await fs6.rm(outPath, { force: true }).catch(() => {
    });
    if (err instanceof MediaError) throw err;
    const msg = err instanceof Error ? err.message : String(err);
    throw new MediaError(classifyFailure(msg) ?? `Hosting failed: ${msg.slice(0, 250)}`);
  } finally {
    await fs6.rm(tmpDir, { recursive: true, force: true }).catch(() => {
    });
  }
}
function normaliseSegments(segments, duration, base) {
  const full = { ...base, start: 0, end: duration };
  if (!segments || segments.length === 0) return [full];
  const clean = segments.map((s) => {
    const from = {
      zoom: Number.isFinite(s.zoom) ? s.zoom : base.zoom,
      offsetX: Number.isFinite(s.offsetX) ? s.offsetX : base.offsetX,
      offsetY: Number.isFinite(s.offsetY) ? s.offsetY : base.offsetY
    };
    const target = s.to ? {
      zoom: Number.isFinite(s.to.zoom) ? s.to.zoom : from.zoom,
      offsetX: Number.isFinite(s.to.offsetX) ? s.to.offsetX : from.offsetX,
      offsetY: Number.isFinite(s.to.offsetY) ? s.to.offsetY : from.offsetY
    } : null;
    return {
      ...from,
      to: target,
      ease: s.ease ?? "inOut",
      easeFrom: s.easeFrom,
      easeTo: s.easeTo,
      /* A two-person shot: the faces to stack instead of one framing. */
      ...(Array.isArray(s.dual) && s.dual.length === 2 ? { dual: s.dual } : {}),
      /* Facecam + Gameplay: a stretch shown split. */
      ...(s.split === true ? { split: true } : {}),
      /* A shot with nobody to follow: the whole frame on a blurred copy of
       * itself instead of a crop (see blurFitFilter). */
      ...(s.fit === "blur" ? { fit: "blur" } : {}),
      start: Math.max(0, Math.min(duration, s.start)),
      end: Math.max(0, Math.min(duration, s.end)),
      // Kept so a clamped segment can be re-parameterised onto its own curve.
      rawStart: s.start,
      rawEnd: s.end
    };
  }).filter((s) => s.end - s.start > 0.05).sort((a, b) => a.start - b.start);
  if (clean.length === 0) return [full];
  const out = [];
  let cursor = 0;
  for (const seg of clean) {
    const start = Math.max(seg.start, cursor);
    if (seg.end - start <= 0.05) continue;
    if (start - cursor > 0.05) {
      out.push({ ...base, start: cursor, end: start });
    }
    const span = seg.rawEnd - seg.rawStart;
    const full2 = {
      zoom: seg.zoom,
      offsetX: seg.offsetX,
      offsetY: seg.offsetY,
      to: seg.to,
      ease: seg.ease,
      easeFrom: seg.easeFrom,
      easeTo: seg.easeTo,
      ...(seg.fit ? { fit: seg.fit } : {}),
      start: seg.rawStart,
      end: seg.rawEnd
    };
    if (seg.to && span > 0.01 && (start > seg.rawStart + 1e-3 || seg.end < seg.rawEnd - 1e-3)) {
      out.push(sliceSegment(full2, start, seg.end));
    } else {
      out.push({ ...full2, ...(seg.dual ? { dual: seg.dual } : {}), ...(seg.split ? { split: true } : {}), start, end: seg.end });
    }
    cursor = seg.end;
  }
  if (duration - cursor > 0.05) out.push({ ...base, start: cursor, end: duration });
  return out.length > 0 ? out : [full];
}
/* Share of the frame's height the picture takes on a blurred backdrop, when
 * its full width would give it less. A 16:9 picture at full width is a strip
 * under a third of a 9:16 screen; at 42% it is readable and loses an eighth
 * of its width on each side. */
var BLUR_FIT_HEIGHT = 0.42;
/** Whether a source is wide enough for the blurred backdrop to show. */
function canBlurFit(srcW, srcH) {
  return srcW > 0 && srcH > 0 && srcW * TARGET_H > srcH * TARGET_W * 1.02;
}
/**
 * The whole picture on a blurred, enlarged copy of itself.
 *
 * For a shot with nobody to follow (a screen, a wide shot, a pitch, a
 * product): a 9:16 crop of it keeps the middle third and hopes. This is the
 * layout OpenShorts (github.com/mutonby/openshorts) gives such shots.
 *
 * Returns a filter graph with one input and one output, so it can stand
 * wherever a crop chain stands; `tag` keeps its labels apart when a clip has
 * several such stretches. The backdrop is blurred at a quarter of the size:
 * the detail is thrown away anyway, and a full-size blur costs sixteen times
 * as much.
 */
function blurFitFilter(srcW, srcH, tag = "") {
  const even = (n) => Math.max(2, 2 * Math.round(n / 2));
  const fullH = even(TARGET_W * srcH / srcW);
  const wantH = even(TARGET_H * BLUR_FIT_HEIGHT);
  const height = Math.min(TARGET_H, Math.max(fullH, wantH));
  const picture = fullH >= wantH
    ? `scale=${TARGET_W}:${height}:flags=lanczos`
    : `scale=${even(height * srcW / srcH)}:${height}:flags=lanczos,crop=${TARGET_W}:${height}`;
  const smallW = even(TARGET_W / 4), smallH = even(TARGET_H / 4);
  const label = `bf${tag}`;
  return [
    `split=2[${label}s][${label}p]`,
    `[${label}s]scale=${smallW}:${smallH}:force_original_aspect_ratio=increase:flags=bilinear,crop=${smallW}:${smallH},gblur=sigma=20,scale=${TARGET_W}:${TARGET_H}:flags=bilinear,eq=brightness=-0.07[${label}b]`,
    `[${label}p]${picture}[${label}f]`,
    `[${label}b][${label}f]overlay=0:${Math.round((TARGET_H - height) / 2)},setsar=1`
  ].join(";");
}
function buildCropFilter(crop, srcW = 0, srcH = 0, tag = "") {
  if (crop.fit === "blur" && canBlurFit(srcW, srcH)) return blurFitFilter(srcW, srcH, tag);
  /*
   * Zoom for a 9:16 export.
   *
   * 1.0 is "cover": the source is scaled just enough to fill the frame, which
   * on a 16:9 source means the left and right sides are cropped away.
   * Above 1.0 crops in tighter. Below 1.0 pulls back to reveal more of the
   * frame, which cannot fill 9:16 any more, so the leftover is padded.
   *
   * When the source size is known the geometry is worked out in pixels. That
   * keeps `crop` from ever being asked for a region larger than the scaled
   * frame, which is what made zoom-out fail with "Error reinitializing filters".
   */
  const zoom = Math.max(0.1, Math.min(10, Number.isFinite(crop.zoom) ? crop.zoom : 1));
  const ox = Math.min(1, Math.max(-1, Number.isFinite(crop.offsetX) ? crop.offsetX : 0));
  const oy = Math.min(1, Math.max(-1, Number.isFinite(crop.offsetY) ? crop.offsetY : 0));
  const barColor = typeof crop.barColor === "string" && /^#[0-9a-f]{6}$/i.test(crop.barColor) ? `0x${crop.barColor.slice(1)}` : "black";
  if (srcW > 0 && srcH > 0) {
    /* h264 with yuv420p needs even dimensions. */
    const even = (n) => Math.max(2, 2 * Math.round(n / 2));
    /* 0.50× is the full-frame letterbox choice: preserve the complete 16:9
     * source at output width and pad only above and below. Between 0.51× and
     * 0.99× the normal geometry produces a gradual crop reduction, rather
     * than jumping straight to the complete 16:9 frame. */
    if (zoom <= 0.5 && srcW > srcH) {
      const fullW = TARGET_W;
      const fullH = even(TARGET_W * srcH / srcW);
      const barY = Math.round((TARGET_H - fullH) / 2);
      return `scale=${fullW}:${fullH}:flags=lanczos,pad=${TARGET_W}:${TARGET_H}:0:${barY}:${barColor},setsar=1`;
    }
    const cover = Math.max(TARGET_W / srcW, TARGET_H / srcH);
    const scaledW = even(srcW * cover * zoom);
    const scaledH = even(srcH * cover * zoom);
    const cropW = Math.min(TARGET_W, scaledW);
    const cropH = Math.min(TARGET_H, scaledH);
    const slackX = Math.max(0, scaledW - cropW);
    const slackY = Math.max(0, scaledH - cropH);
    const x = Math.round(slackX / 2 + ox * (slackX / 2));
    const y = Math.round(slackY / 2 + oy * (slackY / 2));
    /* Cut the kept region out of the source, then enlarge only that. Enlarging
     * the whole frame and throwing most of it away gives the same picture for
     * several times the work: a 9:16 crop keeps a third of a 16:9 frame. */
    const k = cover * zoom;
    const fromW = Math.min(even(srcW), even(cropW / k));
    const fromH = Math.min(even(srcH), even(cropH / k));
    const fromX = Math.max(0, Math.min(srcW - fromW, Math.round(x / k)));
    const fromY = Math.max(0, Math.min(srcH - fromH, Math.round(y / k)));
    const parts = [`crop=${fromW}:${fromH}:${fromX}:${fromY}`, `scale=${cropW}:${cropH}:flags=lanczos`];
    /*
     * A 9:16 crop out of a 16:9 source only keeps about a third of its width,
     * so the kept region is enlarged by `cover * zoom`. On a low-resolution
     * source that is a large enlargement and the result looks soft. A light
     * unsharp pass restores some of the apparent detail; the amount is kept
     * modest so it does not ring around edges.
     */
    const upscale = cover * zoom;
    if (upscale >= 2) {
      const amount = Math.min(0.8, 0.25 * (upscale - 1)).toFixed(2);
      parts.push(`unsharp=5:5:${amount}:5:5:0.0`);
    }
    /* Only needed when pulled back far enough that the frame is not covered. */
    if (cropW !== TARGET_W || cropH !== TARGET_H) {
      parts.push(
        `pad=${TARGET_W}:${TARGET_H}:${Math.round((TARGET_W - cropW) / 2)}:${Math.round((TARGET_H - cropH) / 2)}:${barColor}`
      );
    }
    parts.push("setsar=1");
    return parts.join(",");
  }
  /* Source size unknown: stay at or above cover so the crop is always valid. */
  const safeZoom = Math.max(1, zoom);
  const scale = `scale=iw*${safeZoom}*max(${TARGET_W}/iw\\,${TARGET_H}/ih):ih*${safeZoom}*max(${TARGET_W}/iw\\,${TARGET_H}/ih):flags=lanczos`;
  const ex = `(iw-${TARGET_W})/2+${ox}*max(0\\,(iw-${TARGET_W})/2)`;
  const ey = `(ih-${TARGET_H})/2+${oy}*max(0\\,(ih-${TARGET_H})/2)`;
  return `${scale},crop=${TARGET_W}:${TARGET_H}:${ex}:${ey},setsar=1`;
}
var ZOOMPAN_MAX = 10;
function bandFor(srcW, srcH) {
  const cover = Math.max(TARGET_W / srcW, TARGET_H / srcH);
  const bandW = 2 * Math.round(srcW * cover / 2);
  const bandH = 2 * Math.round(srcH * cover / 2);
  return { bandW, bandH };
}
function windowFor(bandW, bandH, crop) {
  /* zoompan works inside a fixed band, so it cannot pull back past cover. */
  const zoom = Math.min(10, Math.max(1, crop.zoom));
  const w = TARGET_W / zoom, h = TARGET_H / zoom;
  const slackX = Math.max(0, bandW - w), slackY = Math.max(0, bandH - h);
  const ox = Math.min(1, Math.max(-1, crop.offsetX));
  const oy = Math.min(1, Math.max(-1, crop.offsetY));
  return { x: slackX / 2 * (1 + ox), y: slackY / 2 * (1 + oy), w, h };
}
function canvasForSegment(seg, bandW, bandH) {
  const to = segmentTarget(seg);
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  const STEPS = 32;
  for (let i = 0; i <= STEPS; i++) {
    const c = interpolateCrop(seg, to, seg.ease ?? "inOut", curveProgress(seg, i / STEPS));
    const w = windowFor(bandW, bandH, c);
    minX = Math.min(minX, w.x);
    minY = Math.min(minY, w.y);
    maxX = Math.max(maxX, w.x + w.w);
    maxY = Math.max(maxY, w.y + w.h);
  }
  const MARGIN = 8;
  minX -= MARGIN;
  minY -= MARGIN;
  maxX += MARGIN;
  maxY += MARGIN;
  const k = 2 * Math.ceil(
    Math.max((maxX - minX) / TARGET_W, (maxY - minY) / TARGET_H) * (TARGET_W / 9) / 2
  );
  /* Same shape as the output frame: 9:16 normally, 9:8 for a split-screen panel. */
  const canvasW = 9 * k, canvasH = 2 * Math.round(9 * k * TARGET_H / TARGET_W / 2);
  const originX = 2 * Math.floor(((minX + maxX) / 2 - canvasW / 2) / 2);
  const originY = 2 * Math.floor(((minY + maxY) / 2 - canvasH / 2) / 2);
  return { canvasW, canvasH, originX, originY };
}
function splitForZoomCap(seg, srcW, srcH, depth = 0) {
  const { bandW, bandH } = bandFor(srcW, srcH);
  const { canvasW } = canvasForSegment(seg, bandW, bandH);
  const maxZoom = Math.min(4, Math.max(
    framingAt(seg, seg.start).zoom,
    framingAt(seg, seg.end).zoom
  ));
  if (canvasW * maxZoom / TARGET_W <= ZOOMPAN_MAX * 0.95 || depth >= 5) return [seg];
  const mid = (seg.start + seg.end) / 2;
  const first = sliceSegment(seg, seg.start, mid);
  const second = sliceSegment(seg, mid, seg.end);
  return [
    ...splitForZoomCap(first, srcW, srcH, depth + 1),
    ...splitForZoomCap(second, srcW, srcH, depth + 1)
  ];
}
function buildAnimatedCropFilter(opts) {
  const { segment, srcW, srcH, fps } = opts;
  if (!(srcW > 0 && srcH > 0 && fps > 0)) return null;
  const duration = segment.end - segment.start;
  if (!(duration > 0.01)) return null;
  const { bandW, bandH } = bandFor(srcW, srcH);
  const { canvasW, canvasH, originX, originY } = canvasForSegment(segment, bandW, bandH);
  const interX = Math.max(0, originX);
  const interY = Math.max(0, originY);
  const interW = Math.min(bandW, originX + canvasW) - interX;
  const interH = Math.min(bandH, originY + canvasH) - interY;
  if (interW <= 0 || interH <= 0) return null;
  const evenDown = (v) => 2 * Math.floor(v / 2);
  const cropW = evenDown(interW), cropH = evenDown(interH);
  const padX = interX - originX, padY = interY - originY;
  if (cropW <= 0 || cropH <= 0) return null;
  if (padX + cropW > canvasW || padY + cropH > canvasH) return null;
  const to = segmentTarget(segment);
  const ease = segment.ease ?? "inOut";
  const [p0, p1] = easeWindow(segment);
  const local = `min(1\\,max(0\\,it/${duration.toFixed(6)}))`;
  const progress = p0 === 0 && p1 === 1 ? local : `(${p0.toFixed(6)}+${(p1 - p0).toFixed(6)}*${local})`;
  const e = easeExpr(ease, progress);
  const z0 = Math.min(4, Math.max(1, segment.zoom));
  const z1 = Math.min(4, Math.max(1, to.zoom));
  const zoomExpr = Math.abs(z1 - z0) < 1e-3 ? `${(canvasW * z0 / TARGET_W).toFixed(6)}` : `${(canvasW * z0 / TARGET_W).toFixed(6)}*pow(${(z1 / z0).toFixed(9)}\\,${e})`;
  const lerp = (a, b) => Math.abs(b - a) < 1e-4 ? `${a.toFixed(6)}` : `(${a.toFixed(6)}+${(b - a).toFixed(6)}*${e})`;
  const ox = lerp(
    Math.min(1, Math.max(-1, segment.offsetX)),
    Math.min(1, Math.max(-1, to.offsetX))
  );
  const oy = lerp(
    Math.min(1, Math.max(-1, segment.offsetY)),
    Math.min(1, Math.max(-1, to.offsetY))
  );
  const xExpr = `max(0\\,${bandW}-${canvasW}/zoom)/2*(1+${ox})-${originX}`;
  const yExpr = `max(0\\,${bandH}-${canvasH}/zoom)/2*(1+${oy})-${originY}`;
  return [
    `scale=${bandW}:${bandH}:flags=lanczos`,
    `crop=${cropW}:${cropH}:${interX}:${interY}`,
    `pad=${canvasW}:${canvasH}:${padX}:${padY}`,
    `zoompan=z='${zoomExpr}':x='${xExpr}':y='${yExpr}':d=1:s=${TARGET_W}x${TARGET_H}:fps=${fps.toFixed(6)}`,
    `setsar=1`
  ].join(",");
}
/* One heavy media job at a time. Four clips rendered together each ran their
 * own ffmpeg and pushed a 2 GiB instance over its memory limit, which killed
 * the server and failed every render in flight. Queued, they finish one after
 * another within the same memory. */
var heavyQueue = Promise.resolve();
function queueHeavy(task) {
  const run = heavyQueue.then(task, task);
  heavyQueue = run.then(() => {}, () => {});
  return run;
}
function renderClipFromHosted(opts) {
  return queueHeavy(async () => {
    /* A split-screen style renders the speaker into the top half. The crop
     * helpers read the frame height from TARGET_H; renders run one at a time,
     * so it can be switched for the length of this one. */
    const fullHeight = TARGET_H;
    /* Dual Speaker switches between split and full-height shots within one
     * clip, so it halves the height itself, only for its two-person panels. */
    if (splitKind(opts.layout?.style) && !Array.isArray(opts.layout?.segments)) TARGET_H = fullHeight / 2;
    try {
      return await renderClipFromHostedNow(opts);
    } finally {
      TARGET_H = fullHeight;
    }
  });
}
/**
 * Runs scripts/auto_frame.py on part of a hosted file. Resolves to
 * `{ found, segments, faceCoverage, shots, reason }`; `found` is false when
 * too few faces were seen to trust the result.
 */
/* The same part of the same file gives the same answer, and it is asked for
 * by the preview and again by the render: work it out once. */
const framingRuns = new Map();
function detectFraming(hostedPath, startInFile, duration, mode) {
  /* Facecam + Gameplay comes out of the same pass as the normal framing, so
   * the preview, the style and the automatic choice share one run. */
  if (mode === "facecam") return detectFraming(hostedPath, startInFile, duration).then(gamingFraming);
  const key = `${hostedPath}:${Number(startInFile).toFixed(2)}:${Number(duration).toFixed(2)}:${mode ?? ""}`;
  const known = framingRuns.get(key);
  if (known) return known;
  const run = analyseFraming(hostedPath, startInFile, duration, mode);
  if (framingRuns.size >= 100) framingRuns.delete(framingRuns.keys().next().value);
  framingRuns.set(key, run);
  run.catch(() => framingRuns.delete(key));
  return run;
}
async function analyseFraming(hostedPath, startInFile, duration, mode) {
  const ffmpeg = await findFfmpeg();
  if (!ffmpeg) throw new Error(FFMPEG_MISSING);
  const meta = await probeMedia(hostedPath);
  const { stdout } = await queueHeavy(() => promisify(execFile)(
    process.env.AUTO_FRAME_PYTHON ?? WHISPER_PYTHON,
    [
      path3.join(process.cwd(), "scripts", "auto_frame.py"), hostedPath,
      String(Math.max(0, startInFile)), String(duration), String(meta.width), String(meta.height),
      /* "dual" marks the shots with two people in them. */
      ...(mode ? [mode] : [])
    ],
    { timeout: 3e5, maxBuffer: 8 * 1024 * 1024, env: { ...process.env, CLIP_MAKER_FFMPEG: ffmpeg } }
  ));
  const result = JSON.parse(stdout);
  const segments = Array.isArray(result.segments) ? result.segments : [];
  /* Too few faces to trust the framing, unless the plan is exactly that:
   * nobody to follow, so the whole frame is shown on a blurred backdrop. */
  const fitted = segments.filter((seg) => seg.fit === "blur").length;
  const found = segments.length > 0 && ((result.faceCoverage ?? 0) >= 0.15 || fitted > 0);
  return {
    found, segments: found ? segments : [], faceCoverage: result.faceCoverage ?? 0, shots: result.shots ?? 0, reason: result.reason ?? null,
    fitted: found ? fitted : 0,
    width: meta.width, height: meta.height,
    /* A game stream with a facecam: where the facecam is, and when the
     * camera fills the screen instead (scripts/auto_frame.py). */
    ...(result.gaming?.facecam && Array.isArray(result.gaming.runs) ? { gamingTimeline: result.gaming } : {})
  };
}
/**
 * Facecam + Gameplay for a clip, shot by shot: `segments` mark the stretches
 * shown split (`split: true`, facecam above the game) and the ones where the
 * camera fills the screen, which keep a normal full-height crop on the
 * streamer. `found` is false when the clip has no facecam.
 */
function gamingFraming(result) {
  const timeline = result.gamingTimeline;
  const gaming = timeline ? gamingSplitPlan([timeline.facecam], result.width, result.height, {
    minShare: 0.12, picture: timeline.picture
  }) : null;
  if (!gaming) return { found: false, gaming: null, segments: [], width: result.width, height: result.height };
  const segments = timeline.runs
    .filter((run) => Number.isFinite(run.start) && Number.isFinite(run.end) && run.end > run.start)
    .map((run) => run.split
      ? { start: run.start, end: run.end, zoom: 1, offsetX: 0, offsetY: 0, split: true }
      : { start: run.start, end: run.end, zoom: Number.isFinite(run.zoom) ? run.zoom : 1, offsetX: Number.isFinite(run.offsetX) ? run.offsetX : 0, offsetY: 0 });
  return { found: true, gaming, segments, width: result.width, height: result.height };
}
async function renderClipFromHostedNow(opts) {
  const offset = opts.hostedOffset ?? 0;
  const start = Math.max(0, opts.startTime - offset);
  const end = opts.endTime - offset;
  const crop = opts.crop ?? DEFAULT_CROP;
  const captions = opts.captions && hasCaptions(opts.captions.words) ? opts.captions : null;
  const scale = opts.scale ?? 1;
  const barColor = opts.barColor ?? "#000000";
  const overlays = Array.isArray(opts.textOverlays) ? opts.textOverlays : [];
  if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) {
    throw new MediaError("Clip end time must be after the start time.");
  }
  if (end - start > 600) {
    throw new MediaError("Clips longer than 10 minutes are not supported.");
  }
  const ffmpeg = await findFfmpeg();
  if (!ffmpeg) throw new MediaError(FFMPEG_MISSING);
  try {
    await fs6.access(opts.hostedPath);
  } catch {
    throw new MediaError("The hosted video file is missing. Re-host the video and try again.");
  }
  const hostedMeta = await probeMedia(opts.hostedPath).catch(() => null);
  if (hostedMeta && hostedMeta.duration > 0 && start >= hostedMeta.duration - 0.1) {
    throw new MediaError(
      `CLIP_BEYOND_IMPORT:${start.toFixed(0)}:${hostedMeta.duration.toFixed(0)}`
    );
  }
  await ensureDirs();
  const sourceDuration = end - start;
  /* Jump cuts shorten the clip. Everything below works on the cut timeline:
   * captions, overlays and framing are shifted onto it first. */
  const cuts = normaliseCuts(opts.cuts, sourceDuration);
  const duration = sourceDuration - cutSeconds(cuts);
  const cutCaptions = captions && cuts.length ? { ...captions, words: shiftTimed(captions.words, cuts) } : captions;
  const cutOverlays = shiftTimed(overlays, cuts);
  const cutSegments = shiftTimed(opts.segments, cuts);
  /* Top 5 clips already have no captions and receive their shared overlay in
   * the final composition. Encode them with a bounded fast profile so one
   * rank cannot spend fifteen minutes on an unnecessarily slow intermediate. */
  const rankedProfile = opts.renderProfile === "top5";
  /* The final Top 5 composition is 30 fps, so ranked intermediates must not
   * waste CPU encoding a 60 fps source that will be reduced immediately. */
  const outputFps = rankedProfile ? 30 : Math.round(hostedMeta?.fps || 30);
  /* "veryfast" encodes several times quicker than "slow" at the same quality
   * setting, for a somewhat larger file, which matters on a small server.
   * CLIP_MAKER_X264_PRESET picks another x264 preset. */
  const presetChoice = process.env.CLIP_MAKER_X264_PRESET?.trim();
  const encoderPreset = /^(ultrafast|superfast|veryfast|faster|fast|medium|slow|slower)$/.test(presetChoice ?? "")
    ? presetChoice : rankedProfile ? "medium" : "veryfast";
  const outputCrf = rankedProfile ? "18" : (hostedMeta && hostedMeta.width >= 1280 ? "17" : "18");
  const renderTimeout = rankedProfile ? 3e5 : 9e5;
  const captionKey = captions ? crypto2.createHash("sha1").update(JSON.stringify({ w: captions.words, s: captions.style })).digest("hex").slice(0, 8) : "nocap";
  /* Video style: split-screen geometry for the top panel and what goes below. */
  const styleId = VIDEO_STYLES[opts.layout?.style] ? opts.layout.style : "normal";
  /* Dual Speaker brings its own shot-by-shot framing: full-height shots that
   * follow one person, and two-person shots marked `dual`. */
  /* Facecam + Gameplay likewise: split stretches (`split`) and full-camera
   * stretches that keep a normal crop. */
  const smartGaming = styleId === "gaming" && Array.isArray(opts.layout?.segments) && opts.layout?.gaming?.top && hostedMeta?.width > 0;
  const smartDual = (styleId === "dual" || smartGaming) && Array.isArray(opts.layout?.segments) && hostedMeta?.width > 0;
  const split = !smartDual && splitKind(styleId) && hostedMeta?.width > 0
    ? planSplit({ kind: splitKind(styleId), people: opts.layout.people, gaming: opts.layout.gaming, srcW: hostedMeta.width, srcH: hostedMeta.height, crop, segments: cutSegments })
    : null;
  if (splitKind(styleId) && !split && !smartDual) throw new MediaError("This video style could not be built for this clip.");
  const bottom = split?.bottom ?? null;
  const normalised = smartDual
    ? normaliseSegments(shiftTimed(opts.layout.segments, cuts), duration, { ...crop, zoom: 1, offsetX: 0, offsetY: 0 })
    : normaliseSegments(split ? split.segments : cutSegments, duration, split ? split.crop : crop);
  const segments = hostedMeta && hostedMeta.width > 0 && hostedMeta.height > 0 ? normalised.flatMap(
    (s) => isAnimated(s) ? splitForZoomCap(s, hostedMeta.width, hostedMeta.height) : [s]
  ) : normalised;
  /* The blurred backdrop is for the full 9:16 frame. A split-screen panel is
   * wide enough already and has a layout of its own. */
  if (split || smartDual) for (const seg of segments) delete seg.fit;
  const moving = segments.some(isAnimated);
  const segmentKey = segments.length > 1 || moving || segments.some((seg) => seg.fit)
    ? crypto2.createHash("sha1").update(JSON.stringify(segments)).digest("hex").slice(0, 8) : "static";
  const styleKey = styleId === "normal" ? null : {
    style: styleId, bg: opts.layout.backgroundPath ? path5.basename(opts.layout.backgroundPath) : null, people: opts.layout.people ?? null,
    ...(opts.layout.gaming ? { gaming: opts.layout.gaming, fillPanels: true } : {}),
    ...(smartDual ? { pairs: segments.filter((seg) => seg.dual || seg.split).map((seg) => [seg.start, seg.end, seg.dual ?? "split"]) } : {})
  };
  const effectsKey = scale !== 1 || overlays.length || cuts.length || styleKey
    ? crypto2.createHash("sha1").update(JSON.stringify({ scale, barColor, overlays, ...(cuts.length ? { cuts } : {}), ...(styleKey ? { styleKey } : {}) })).digest("hex").slice(0, 8)
    : "";
  const fileName = clipFileName(
    opts.clipId,
    `${path5.basename(opts.hostedPath)}:${captionKey}:${segmentKey}${effectsKey ? `:${effectsKey}` : ""}`,
    start,
    end,
    crop.zoom,
    crop.offsetX,
    crop.offsetY,
    crop.barColor
  );
  const outPath = path5.join(CLIPS_DIR, fileName);
  try {
    const existing = await fs6.stat(outPath);
    if (existing.size > 0) {
      try {
        await assertPlayableMp4(outPath, "Cached clip");
        return { fileName, url: urlFor("clip", fileName), bytes: existing.size };
      } catch {
        await fs6.rm(outPath, { force: true }).catch(() => {});
      }
    }
  } catch {
  }
  const publishPath = `${outPath}.render.mp4`;
  await fs6.rm(publishPath, { force: true }).catch(() => {});
  const tmpDir = await fs6.mkdtemp(path5.join(RENDER_TMP_DIR, `clip-${opts.clipId}-`));
  try {
    /* Picture treatment for the style (zooms, grade), before captions. */
    const captionFilter = bottom ? [] : montageFilters(styleId, { words: cutCaptions?.words ?? [], duration, fps: outputFps });
    if (scale < 1 && !bottom) {
      const width = 2 * Math.round(TARGET_W * scale / 2);
      const height = 2 * Math.round(TARGET_H * scale / 2);
      captionFilter.push(`scale=${width}:${height}:flags=lanczos`, `pad=${TARGET_W}:${TARGET_H}:(ow-iw)/2:(oh-ih)/2:color=0x${barColor.slice(1)}`);
    }
    if (captions || overlays.length) {
      await fs6.writeFile(
        path5.join(tmpDir, CAPTION_FILE),
        buildAssFile(
          cutCaptions?.words ?? [], montageCaptionStyle(styleId, captions?.style ?? DEFAULT_CAPTION_STYLE), duration, captions?.synced ?? true, cutOverlays,
          /* Captions sit across the join while the picture is split. */
          segments.filter((seg) => seg.dual).map((seg) => [seg.start, seg.end])
        ),
        "utf8"
      );
      const fontsRel = filterRelativePath(tmpDir, FONTS_DIR);
      captionFilter.push(`ass=${CAPTION_FILE}:fontsdir=${fontsRel}`);
    }
    const videoArgs = [];
    /* Drop the cut ranges from picture and sound, then renumber timestamps so
     * the remaining pieces sit back to back. */
    const keep = cuts.length ? keepExpression(cuts, sourceDuration) : null;
    const cutVideo = keep ? [`select='${keep}'`, "setpts=N/FRAME_RATE/TB"] : [];
    /* One half of a two-person shot: the same crop maths at half the height. */
    const panelFor = (person) => {
      const fullHeight = TARGET_H;
      TARGET_H = fullHeight / 2;
      try {
        return buildCropFilter({ ...facePanelCrop(person, hostedMeta.width, hostedMeta.height), barColor: crop.barColor }, hostedMeta.width, hostedMeta.height);
      } finally {
        TARGET_H = fullHeight;
      }
    };
    const framingFor = (seg, index = "") => {
      if (!isAnimated(seg)) return buildCropFilter(seg, hostedMeta?.width ?? 0, hostedMeta?.height ?? 0, index);
      const animated = buildAnimatedCropFilter({
        segment: seg,
        srcW: hostedMeta?.width ?? 0,
        srcH: hostedMeta?.height ?? 0,
        fps: hostedMeta?.fps ?? 0
      });
      if (animated) return animated;
      console.warn(
        `[Render] Clip ${opts.clipId}: cannot animate framing without source size/rate \u2014 holding the segment's starting framing instead.`
      );
      return buildCropFilter(framingAt(seg, seg.start), hostedMeta?.width ?? 0, hostedMeta?.height ?? 0);
    };
    /* Split screen: the speaker panel, the lower panel, stacked, then captions
     * across the join. */
    const stacked = (mainGraph) => {
      const w = hostedMeta?.width ?? 0, h = hostedMeta?.height ?? 0;
      const lower = bottom.type === "background"
        ? `[1:v]fps=${outputFps},scale=${TARGET_W}:${TARGET_H}:force_original_aspect_ratio=increase:flags=lanczos,crop=${TARGET_W}:${TARGET_H},setsar=1,format=yuv420p[vbot]`
        : `[0:v]${[...cutVideo, bottom.type === "gameplay" ? gamingPanelFilter(bottom.region, w, h) : buildCropFilter(bottom.crop, w, h), "format=yuv420p"].join(",")}[vbot]`;
      return [
        ...mainGraph,
        lower,
        `[vmain][vbot]vstack=inputs=2:shortest=1[vstk]`,
        `[vstk]${captionFilter.length ? captionFilter.join(",") : "null"}[vout]`
      ].join(";");
    };
    if (bottom?.type === "gameplay") {
      const main = [...cutVideo, gamingPanelFilter(opts.layout.gaming.top, hostedMeta.width, hostedMeta.height)].join(",");
      videoArgs.push("-filter_complex", stacked([`[0:v]${main}[vmain]`]), "-map", "[vout]", "-map", "0:a?");
    } else if (bottom && segments.length <= 1 && !moving) {
      const main = [...cutVideo, buildCropFilter(segments[0], hostedMeta?.width ?? 0, hostedMeta?.height ?? 0), "format=yuv420p"].join(",");
      videoArgs.push("-filter_complex", stacked([`[0:v]${main}[vmain]`]), "-map", "[vout]", "-map", "0:a?");
    } else if (segments.length <= 1 && !moving && !segments[0]?.dual && !segments[0]?.split) {
      videoArgs.push(
        "-vf",
        [
          ...cutVideo,
          buildCropFilter(segments[0], hostedMeta?.width ?? 0, hostedMeta?.height ?? 0),
          ...captionFilter
        ].join(",")
      );
    } else {
      const source = (i) => keep ? `[cut${i}]` : "[0:v]";
      const parts = segments.map((seg, i) => {
        const piece = `${source(i)}trim=start=${seg.start.toFixed(3)}:end=${seg.end.toFixed(3)},setpts=PTS-STARTPTS`;
        if (seg.split && smartGaming) {
          /* Facecam above, the game below. */
          const { top: cam, bottom: game } = opts.layout.gaming;
          return [
            `${piece},split=2[g${i}a][g${i}b]`,
            `[g${i}a]${gamingPanelFilter(cam, hostedMeta.width, hostedMeta.height)}[g${i}t]`,
            `[g${i}b]${gamingPanelFilter(game, hostedMeta.width, hostedMeta.height)}[g${i}l]`,
            `[g${i}t][g${i}l]vstack=inputs=2,setsar=1[v${i}]`
          ].join(";");
        }
        if (!seg.dual) return `${piece},${framingFor(seg, i)},setsar=1,format=yuv420p[v${i}]`;
        /* Two people: each gets a half, left person on top. */
        return [
          `${piece},split=2[d${i}a][d${i}b]`,
          `[d${i}a]${panelFor(seg.dual[0])}[d${i}t]`,
          `[d${i}b]${panelFor(seg.dual[1])}[d${i}l]`,
          `[d${i}t][d${i}l]vstack=inputs=2[v${i}]`
        ].join(";");
      });
      const concatInputs = segments.map((_, i) => `[v${i}]`).join("");
      const pieces = [
        ...(keep ? [`[0:v]${cutVideo.join(",")},split=${segments.length}${segments.map((_, i) => `[cut${i}]`).join("")}`] : []),
        ...parts,
        `${concatInputs}concat=n=${segments.length}:v=1:a=0[vcat]`
      ];
      const graph = bottom
        ? stacked([...pieces, `[vcat]format=yuv420p[vmain]`])
        : [...pieces, captionFilter.length > 0 ? `[vcat]${captionFilter.join(",")}[vout]` : `[vcat]null[vout]`].join(";");
      videoArgs.push("-filter_complex", graph, "-map", "[vout]", "-map", "0:a?");
    }
    if (keep) videoArgs.push("-af", `aselect='${keep}',asetpts=N/SR/TB`);
    const args = [
      // -ss before -i seeks quickly; a local file keeps it accurate enough.
      "-ss",
      String(start),
      /* Before -i so it bounds what is read. As an output option it would
       * never be reached once cuts shorten the clip, and ffmpeg would decode
       * the rest of the source for nothing. */
      "-t",
      String(sourceDuration),
      "-i",
      opts.hostedPath,
      /* Lower-panel footage, looped so a short background covers any clip. */
      ...(bottom?.type === "background"
        ? ["-stream_loop", "-1", "-ss", String(opts.layout.backgroundStart ?? 0), "-t", String(sourceDuration), "-i", opts.layout.backgroundPath]
        : []),
      ...videoArgs,
      /*
       * This is the deliverable, so it is encoded for quality rather than speed.
       * CRF 17 with the slow preset is visually near-transparent and leaves
       * enough headroom that the re-encode every social platform applies does
       * not fall apart. High profile keeps 8x8 transforms, which matter for the
       * large flat areas typical of a zoomed crop.
       */
      "-c:v",
      "libx264",
      "-preset",
      encoderPreset,
      "-crf",
      outputCrf,
      "-profile:v",
      "high",
      "-level",
      "4.2",
      "-pix_fmt",
      "yuv420p",
      "-r", String(outputFps),
      "-fps_mode", "cfr",
      "-g", String(outputFps * 2),
      "-c:a",
      "aac",
      "-b:a",
      "192k",
      "-ar",
      "48000",
      "-movflags",
      "+faststart",
      "-tag:v", "avc1",
      // Lanczos for any scaler ffmpeg inserts itself, not just our own filters.
      "-sws_flags",
      "lanczos+accurate_rnd+full_chroma_int",
      // Verbose only with captions: libass reports its font choice at this
      // level, which is how a silent substitution gets caught.
      "-y",
      "-loglevel",
      captions ? "verbose" : "error",
      publishPath
    ];
    const ffmpegLog = await runStreaming(ffmpeg, args, {
      timeout: renderTimeout,
      cwd: tmpDir,
      captureAll: !!captions
    });
    let fontWarning;
    if (captions) {
      const substituted = detectFontSubstitution(ffmpegLog, captions.style.font);
      if (substituted) {
        fontWarning = `Captions were rendered in "${substituted}" because the font "${captions.style.font}" is not available to the renderer.`;
        console.warn(`[Render] Clip ${opts.clipId}: ${fontWarning}`);
      }
    }
    const checked = await assertPlayableMp4(publishPath, "Rendering");
    await fs6.rename(publishPath, outPath);
    return { fileName, url: urlFor("clip", fileName), bytes: checked.stat.size, fontWarning };
  } catch (err) {
    await fs6.rm(publishPath, { force: true }).catch(() => {});
    await fs6.rm(outPath, { force: true }).catch(() => {
    });
    if (err instanceof MediaError) throw err;
    const msg = err instanceof Error ? err.message : String(err);
    if (/fontconfig|cannot load font|ass/i.test(msg) && captions) {
      throw new MediaError(
        "Captions could not be rendered \u2014 the chosen font may be unavailable on the server. Try a different font."
      );
    }
    throw new MediaError(classifyFailure(msg) ?? `Rendering failed: ${msg.slice(0, 250)}`);
  } finally {
    await fs6.rm(publishPath, { force: true }).catch(() => {});
    await fs6.rm(tmpDir, { recursive: true, force: true }).catch(() => {
    });
  }
}
var CAPTION_FILE = "captions.ass";
function detectFontSubstitution(ffmpegLog, requestedFont) {
  const pattern = /fontselect:\s*\(([^,]+),[^)]*\)\s*->\s*([^,\n]+)/g;
  const matches = [];
  let m;
  while ((m = pattern.exec(ffmpegLog)) !== null) {
    matches.push({ requested: m[1].trim(), chosen: m[2].trim() });
  }
  if (matches.length === 0) return null;
  const normalise = (s) => s.toLowerCase().replace(/[-_\s]/g, "").replace(/(bold|regular|medium|black|semibold|light|italic|mt)+$/g, "");
  const wanted = normalise(requestedFont);
  for (const { requested, chosen } of matches) {
    if (normalise(requested) !== wanted) continue;
    if (!normalise(chosen).startsWith(wanted)) return chosen;
  }
  return null;
}

// server/routers.ts
/**
 * A higher-resolution copy of just this clip's range, when the imported file
 * is 1080p or less and the source can supply more. The import is what the
 * editor previews, so it stays small; the export is where sharpness matters.
 * Returns null (render from the import) when nothing better is available.
 */
async function sharperSectionFor(video, clip, hostedPath) {
  if (process.env.CLIP_MAKER_HQ_SECTIONS === "0") return null;
  if (video.sourceType !== "url" || !/^https?:\/\//i.test(video.sourceUrl ?? "")) return null;
  if (clip.endTime - clip.startTime > 180) return null;
  try {
    const current = await probeMedia(hostedPath).catch(() => null);
    const currentRes = current ? Math.min(current.width, current.height) : 0;
    if (currentRes >= 1400) return null;
    const result = await hostVideo({
      videoId: video.id,
      sourceUrl: video.sourceUrl,
      range: { start: clip.startTime, end: clip.endTime },
      maxHeight: 2160,
      sectionOnly: true,
      noFallback: true
    });
    if (Math.min(result.width, result.height) < currentRes * 1.15) return null;
    console.log(`[Render] Clip ${clip.id}: using a ${result.width}x${result.height} source section instead of the ${current?.width}x${current?.height} import.`);
    return { path: localPathFromUrl(result.url), offset: result.offset };
  } catch (error) {
    console.warn(`[Render] Clip ${clip.id}: no sharper source section (${String(error?.message ?? error).slice(0, 160)}); rendering from the import.`);
    return null;
  }
}
/**
 * Turns a clip's saved video style into what the renderer needs: the
 * background file for the footage styles, face positions for the two that
 * split the source itself. Styles that cannot be built fall back to Normal,
 * except a footage style with no footage chosen, which is the user's to fix.
 */
async function resolveLayout(clip, userId, hostedPath, hostedOffset) {
  const style = VIDEO_STYLES[clip.layout?.style] ? clip.layout.style : "normal";
  if (style === "normal") return null;
  const kind = splitKind(style);
  if (!kind) return { style };
  const duration = clip.endTime - clip.startTime;
  if (kind === "background") {
    const background = clip.layout.backgroundVideoId != null ? await getVideoById(clip.layout.backgroundVideoId, userId) : null;
    const backgroundPath = background?.hostedStatus === "ready"
      ? await ensureLocalMedia(background.hostedUrl) ?? localPathFromUrl(background.hostedUrl) : null;
    const meta = backgroundPath ? await probeMedia(backgroundPath).catch(() => null) : null;
    if (!meta) {
      throw new MediaError(`Choose a background video for the "${VIDEO_STYLES[style].label}" style. Upload your gameplay or satisfying footage as a video first, then pick it in the style menu.`);
    }
    /* Start somewhere different for each clip so they do not all open on
     * the same frames of the footage. */
    const room = Math.max(0, meta.duration - duration - 1);
    return { style, backgroundPath, backgroundStart: room > 0 ? Math.round((clip.id * 37.7) % room) : 0 };
  }
  if (kind === "dual") {
    /* Shot by shot: two people on screen are stacked one per half, a shot
     * with one person keeps the whole frame and follows them. */
    try {
      const plan = await detectFraming(hostedPath, clip.startTime - hostedOffset, duration, "dual");
      if (plan.found) {
        const pairs = plan.segments.filter((seg) => seg.dual).length;
        console.log(`[Render] Clip ${clip.id}: Dual Speaker found ${pairs} two-person shot(s) in ${plan.shots} shot(s).`);
        return { style, segments: plan.segments };
      }
    } catch (error) {
      console.warn(`[Render] Clip ${clip.id}: could not find faces for the ${style} style (${String(error.stderr || error.message).slice(0, 160)}).`);
    }
    console.warn(`[Render] Clip ${clip.id}: no faces found for "${style}". Rendering as Normal.`);
    return null;
  }
  if (kind === "gaming") {
    const plan = await detectFraming(hostedPath, clip.startTime - hostedOffset, duration, "facecam").catch((error) => {
      console.warn(`[Render] Clip ${clip.id}: could not look for a facecam (${String(error.stderr || error.message).slice(0, 160)}).`);
      return null;
    });
    if (!plan?.found) {
      console.warn(`[Render] Clip ${clip.id}: no facecam found for "${style}". Rendering as Normal.`);
      return null;
    }
    const full = plan.segments.filter((seg) => !seg.split).length;
    console.log(`[Render] Clip ${clip.id}: Facecam + Gameplay, ${plan.segments.length - full} split and ${full} full-camera stretch(es).`);
    return { style, gaming: plan.gaming, segments: plan.segments };
  }
  let people = [];
  try {
    const ffmpeg = await findFfmpeg();
    const meta = await probeMedia(hostedPath);
    const { stdout } = await queueHeavy(() => promisify(execFile)(
      process.env.AUTO_FRAME_PYTHON ?? WHISPER_PYTHON,
      [
        path3.join(process.cwd(), "scripts", "auto_frame.py"), hostedPath,
        String(Math.max(0, clip.startTime - hostedOffset)), String(duration), String(meta.width), String(meta.height), "people"
      ],
      { timeout: 3e5, maxBuffer: 8 * 1024 * 1024, env: { ...process.env, CLIP_MAKER_FFMPEG: ffmpeg } }
    ));
    people = JSON.parse(stdout).people ?? [];
  } catch (error) {
    console.warn(`[Render] Clip ${clip.id}: could not find faces for the ${style} style (${String(error.stderr || error.message).slice(0, 160)}).`);
  }
  if (people.length < 1) {
    console.warn(`[Render] Clip ${clip.id}: no face found, "${style}" needs one. Rendering as Normal.`);
    return null;
  }
  return { style, people: people.slice(0, 2) };
}
function captionsForClip(clip, video, saved) {
  return buildClipCaptions({
    clipStart: clip.startTime ?? 0,
    clipEnd: clip.endTime ?? 0,
    savedWords: saved?.words,
    savedStyle: saved?.style,
    transcriptWords: video.transcriptWords,
    transcript: video.captionLanguage === "ar-ma" ? undefined : video.transcript,
    videoDuration: video.duration
  });
}
async function signJwt(payload, secret) {
  const key = new TextEncoder().encode(secret);
  return new SignJWT2(payload).setProtectedHeader({ alg: "HS256" }).setIssuedAt().setExpirationTime("30d").sign(key);
}
async function setWebSession(req, res, user, secure = isSecureRequest(req)) {
  const token = await signJwt({ sub: String(user.id), openId: user.openId, appId: ENV.appId, name: user.name || "Clip Maker user" }, ENV.cookieSecret);
  res.cookie(COOKIE_NAME, token, { ...getSessionCookieOptions(req), secure, maxAge: 30 * 24 * 60 * 60 * 1e3 });
}

async function renderTop5Countdown(entries) {
  if (!Array.isArray(entries) || entries.length === 0) {
    throw new MediaError("Add at least one ranked clip before rendering.");
  }
  const ffmpeg = await findFfmpeg();
  if (!ffmpeg) throw new MediaError(FFMPEG_MISSING);
  await ensureDirs();
  const fingerprint = crypto2.createHash("sha1").update(JSON.stringify(entries)).digest("hex").slice(0, 10);
  const fileName = clipFileName(entries[0].clipId, `top5-overlay:${fingerprint}`, 0, entries.length, 1, 0, 0);
  const outPath = path5.join(CLIPS_DIR, fileName);
  const existing = await fs6.stat(outPath).catch(() => null);
  if (existing?.size > 0) {
    try {
      await assertPlayableMp4(outPath, "Cached ranked video");
      return { url: urlFor("clip", fileName), bytes: existing.size };
    } catch {
      await fs6.rm(outPath, { force: true }).catch(() => {});
    }
  }
  const publishPath = `${outPath}.render.mp4`;
  await fs6.rm(publishPath, { force: true }).catch(() => {});

  const tmpDir = await fs6.mkdtemp(path5.join(RENDER_TMP_DIR, "top5-overlay-"));
  try {
    const font = filterRelativePath(tmpDir, path5.join(FONTS_DIR, "Montserrat-Bold.ttf"));
    const timeline = [];
    let elapsed = 0;
    for (let index = 0; index < entries.length; index += 1) {
      const entry = entries[index];
      /* From the storage bucket when this instance does not have it. */
      const sourcePath = await ensureLocalMedia(entry.downloadUrl) ?? localPathFromUrl(entry.downloadUrl);
      if (!sourcePath) throw new MediaError(`Rank ${entry.rank} has no rendered clip file. Render it first.`);
      await fs6.access(sourcePath);
      const meta = await probeMedia(sourcePath);
      if (!meta?.duration || meta.duration <= 0.05) throw new MediaError(`Rank ${entry.rank} rendered clip has no usable duration.`);
      timeline.push({ ...entry, sourcePath, startAt: elapsed, duration: meta.duration });
      elapsed += meta.duration;
    }

    /* Build and normalise the video first, then burn one persistent ranking list over it. */
    const inputArgs = timeline.flatMap((entry) => ["-i", entry.sourcePath]);
    const normalised = timeline.flatMap((_, index) => [
      `[${index}:v]fps=30,scale=1080:1920:force_original_aspect_ratio=decrease,pad=1080:1920:(ow-iw)/2:(oh-ih),setsar=1[v${index}]`,
      `[${index}:a]aresample=48000,aformat=channel_layouts=stereo[a${index}]`
    ]);
    const concatInputs = timeline.map((_, index) => `[v${index}][a${index}]`).join("");
    const filters = [...normalised, `${concatInputs}concat=n=${timeline.length}:v=1:a=1[basev][aout]`];
    let previousVideo = "[basev]";

    for (let index = 0; index < timeline.length; index += 1) {
      const entry = timeline[index];
      const rankFile = path5.join(tmpDir, `rank-number-${index}.txt`);
      const titleFile = path5.join(tmpDir, `rank-title-${index}.txt`);
      await fs6.writeFile(rankFile, entry.showNumber === false ? "" : String(entry.rank), "utf8");
      await fs6.writeFile(titleFile, entry.showTitle === false ? "" : entry.title.trim().toUpperCase().slice(0, 72), "utf8");
      const number = entry.numberPosition || { x: 0.12, y: 0.3 + index * 0.13 };
      const title = entry.titlePosition || { x: 0.42, y: 0.3 + index * 0.13 };
      const accent = /^#[0-9a-fA-F]{6}$/.test(entry.accentColor || "") ? entry.accentColor : "#a3e635";
      const numberSize = Math.max(42, Math.min(220, Math.round(entry.numberSize || 96)));
      const titleSize = Math.max(24, Math.min(112, Math.round(entry.titleSize || 56)));
      const numberOut = `[num${index}]`;
      const titleOut = `[title${index}]`;
      /* Rank numbers remain visible from the first frame. Titles reveal when their matching clip begins and remain revealed. */
      filters.push(`${previousVideo}drawtext=fontfile=${font}:textfile=${path5.basename(rankFile)}:fontcolor=${accent}:fontsize=${numberSize}:borderw=5:bordercolor=black@0.92:x=(${Math.round(number.x * 1080)})-text_w/2:y=(${Math.round(number.y * 1920)})-text_h/2${numberOut}`);
      filters.push(`${numberOut}drawtext=fontfile=${font}:textfile=${path5.basename(titleFile)}:fontcolor=white:fontsize=${titleSize}:borderw=4:bordercolor=black@0.92:x=(${Math.round(title.x * 1080)})-text_w/2:y=(${Math.round(title.y * 1920)})-text_h/2:enable='gte(t\,${entry.startAt.toFixed(3)})'${titleOut}`);
      previousVideo = titleOut;
    }

    filters.push(`${previousVideo}null[vout]`);
    const graph = filters.join(";");
    console.log(`[Top5] Composing ${timeline.length} short ranked clip${timeline.length === 1 ? "" : "s"} (${elapsed.toFixed(1)}s total) with overlay...`);
    await runStreaming(ffmpeg, [
      ...inputArgs, "-filter_complex", graph, "-map", "[vout]", "-map", "[aout]",
      /* Intermediates are already 1080×1920 H.264. Medium/CRF18 preserves a
       * clean final export while avoiding the slow-preset bottleneck on Fly's
       * single shared CPU for a 15-second ranked video. */
      "-c:v", "libx264", "-preset", "medium", "-crf", "18", "-profile:v", "high", "-level", "4.2", "-pix_fmt", "yuv420p", "-r", "30", "-fps_mode", "cfr", "-g", "60",
      "-c:a", "aac", "-b:a", "192k", "-ar", "48000", "-movflags", "+faststart", "-tag:v", "avc1", "-sws_flags", "lanczos+accurate_rnd+full_chroma_int", "-threads", "1", "-y", "-loglevel", "error", publishPath
    ], { timeout: 6e5, cwd: tmpDir });
    const checked = await assertPlayableMp4(publishPath, "Top 5 rendering");
    await fs6.rename(publishPath, outPath);
    console.log(`[Top5] Composition finished for ${timeline.length} ranked clip${timeline.length === 1 ? "" : "s"} and passed playback validation.`);
    return { url: urlFor("clip", fileName), bytes: checked.stat.size };
  } finally {
    await fs6.rm(publishPath, { force: true }).catch(() => {});
    await fs6.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
}

var appRouter = router({
  system: systemRouter,
  // ─── GEMINI AI ────────────────────────────────────────────────────────────
  gemini: geminiRouter,
  extract: extractRouter,
  // ─── AUTH ────────────────────────────────────────────────────────────────
  auth: router({
    /**
     * GET /api/trpc/auth.me
     * Returns the currently authenticated user or null.
     */
    me: publicProcedure.query(({ ctx }) => {
      ctx.res.setHeader("Cache-Control", "no-store");
      const user = ctx.user;
      if (!user) return null;
      const { id, name, email, role, loginMethod, createdAt } = user;
      return { id, name, email, role, loginMethod, createdAt };
    }),
    /**
     * POST /api/trpc/auth.register
     * Register a new user with name, email, and password.
     * Password is hashed with bcrypt before storage.
     */
    register: publicProcedure.input(z4.object({
      name: z4.string().min(2, "Name must be at least 2 characters"),
      email: z4.string().email("Invalid email address"),
      password: z4.string().min(8, "Password must be at least 8 characters")
    })).mutation(async ({ input, ctx }) => {
      if (supabaseAuth) throw new TRPCError5({ code: "FORBIDDEN", message: "Sign in with the link we email you." });
      const existing = await getUserByEmail(input.email);
      if (existing) throw new TRPCError5({ code: "CONFLICT", message: "Email already in use" });
      const passwordHash = await bcrypt.hash(input.password, 12);
      const openId = `email:${nanoid(16)}`;
      await upsertUser({
        openId,
        name: input.name,
        email: input.email,
        loginMethod: "email",
        passwordHash,
        lastSignedIn: /* @__PURE__ */ new Date()
      });
      const user = await getUserByOpenId(openId);
      if (!user) throw new TRPCError5({ code: "INTERNAL_SERVER_ERROR" });
      await setWebSession(ctx.req, ctx.res, user);
      return { success: true, user: { id: user.id, name: user.name, email: user.email, role: user.role } };
    }),
    /**
     * POST /api/trpc/auth.login
     * Authenticate with email and password. Issues a JWT session cookie.
     */
    login: publicProcedure.input(z4.object({
      email: z4.string().email(),
      password: z4.string().min(1)
    })).mutation(async ({ input, ctx }) => {
      if (supabaseAuth) throw new TRPCError5({ code: "FORBIDDEN", message: "Sign in with the link we email you." });
      const user = await getUserByEmail(input.email, { passwordOnly: true });
      if (!user || !user.passwordHash) throw new TRPCError5({ code: "UNAUTHORIZED", message: "Invalid email or password" });
      const valid = await bcrypt.compare(input.password, user.passwordHash);
      if (!valid) throw new TRPCError5({ code: "UNAUTHORIZED", message: "Invalid email or password" });
      await updateUser(user.id, { lastSignedIn: /* @__PURE__ */ new Date() });
      await setWebSession(ctx.req, ctx.res, user);
      return { success: true, user: { id: user.id, name: user.name, email: user.email, role: user.role } };
    }),
    /**
     * POST /api/trpc/auth.logout
     * Clears the session cookie and ends the user session.
     */
    logout: publicProcedure.mutation(({ ctx }) => {
      const cookieOptions = getSessionCookieOptions(ctx.req);
      ctx.res.clearCookie(COOKIE_NAME, { ...cookieOptions, maxAge: -1 });
      return { success: true };
    })
  }),
  // ─── PROFILE ─────────────────────────────────────────────────────────────
  profile: router({
    /**
     * GET /api/trpc/profile.get
     * Returns the current user's profile information.
     */
    get: protectedProcedure.query(async ({ ctx }) => {
      const user = await getUserById(ctx.user.id);
      if (!user) throw new TRPCError5({ code: "NOT_FOUND" });
      return { id: user.id, name: user.name, email: user.email, role: user.role, createdAt: user.createdAt, passwordless: Boolean(supabaseAuth) };
    }),
    /**
     * POST /api/trpc/profile.update
     * Update the current user's name and/or email.
     */
    update: protectedProcedure.input(z4.object({
      name: z4.string().min(2).optional(),
      email: z4.string().email().optional()
    })).mutation(async ({ input, ctx }) => {
      if (input.email) {
        if (supabaseAuth) throw new TRPCError5({ code: "FORBIDDEN", message: "Your email is managed by your sign-in provider." });
        const existing = await getUserByEmail(input.email);
        if (existing && existing.id !== ctx.user.id) throw new TRPCError5({ code: "CONFLICT", message: "Email already in use" });
      }
      await updateUser(ctx.user.id, input);
      return { success: true };
    }),
    /**
     * POST /api/trpc/profile.changePassword
     * Change the current user's password. Requires current password verification.
     */
    changePassword: protectedProcedure.input(z4.object({
      currentPassword: z4.string().min(1),
      newPassword: z4.string().min(8, "New password must be at least 8 characters")
    })).mutation(async ({ input, ctx }) => {
      if (supabaseAuth) throw new TRPCError5({ code: "FORBIDDEN", message: "Your account uses passwordless sign-in." });
      const user = await getUserById(ctx.user.id);
      if (!user || !user.passwordHash) throw new TRPCError5({ code: "BAD_REQUEST", message: "No password set" });
      const valid = await bcrypt.compare(input.currentPassword, user.passwordHash);
      if (!valid) throw new TRPCError5({ code: "UNAUTHORIZED", message: "Current password is incorrect" });
      const passwordHash = await bcrypt.hash(input.newPassword, 12);
      await updateUser(ctx.user.id, { passwordHash });
      return { success: true };
    })
  }),
  // ─── VIDEOS ──────────────────────────────────────────────────────────────
  videos: router({
    /**
     * GET /api/trpc/videos.list
     * Returns all videos belonging to the current user.
     */
    list: protectedProcedure.query(async ({ ctx }) => {
      return getVideosByUser(ctx.user.id);
    }),
    /**
     * GET /api/trpc/videos.get
     * Returns a single video by ID (must belong to current user).
     */
    get: protectedProcedure.input(z4.object({ id: z4.number() })).query(async ({ input, ctx }) => {
      const video = await getVideoById(input.id, ctx.user.id);
      if (!video) throw new TRPCError5({ code: "NOT_FOUND" });
      const mediaPath = video.hostedStatus === "ready" && localPathFromUrl(video.hostedUrl);
      const media = mediaPath ? await fs2.stat(mediaPath).catch(() => null) : null;
      if (media?.size) {
        // A preview can cover just one clip. Report its real length for seeking.
        return { ...video, hostedDuration: await previewDuration(mediaPath, media) };
      }
      if (video.hostedStatus !== "ready") return video;
      /* Not on this instance but in the storage bucket: still ready, and
       * the player gets it from there. */
      const ref = mediaRef(video.hostedUrl);
      const stored = ref ? await storedInfo(ref.kind, ref.name) : null;
      if (stored) {
        const duration = Number(stored.metadata?.duration);
        return { ...video, hostedDuration: Number.isFinite(duration) && duration > 0 ? duration : null };
      }
      if (video.sourceType === "url") {
        return { ...video, hostedStatus: "none", hostedUrl: null, hostProgress: 0 };
      }
      return { ...video, hostedStatus: "error", hostedUrl: null, hostError: "This uploaded file is no longer available. Upload the original video again." };
    }),
    /**
     * POST /api/trpc/videos.create
     * Create a new video entry from a URL or upload reference.
     */
    create: protectedProcedure.input(z4.object({
      title: z4.string().min(1),
      sourceType: z4.enum(["upload", "url"]),
      sourceUrl: z4.string().optional(),
      /**
       * Persisted here because clip rendering derives burned-in captions from
       * it. Without this the transcript stayed in the browser and exports
       * came out with no subtitles.
       */
      transcript: z4.string().optional(),
      duration: z4.number().optional(),
      /**
       * Real word timings from the source caption track. Stored so burned-in
       * captions follow the speech rather than being spread evenly.
       */
      transcriptWords: z4.array(z4.object({
        word: z4.string(),
        start: z4.number(),
        end: z4.number(),
        speaker: z4.string().max(4).optional()
      })).optional(),
      captionLanguage: captionLanguageInput,
      /**
       * Whether this video should have subtitles at all. Off skips every
       * speech-to-text call, so no AI credits are spent, and can be
       * switched on later to transcribe on demand.
       */
      transcriptionEnabled: z4.boolean().default(true)
    })).mutation(async ({ input, ctx }) => {
      const id = await createVideo({
        ...input,
        userId: ctx.user.id,
        status: input.transcript ? "done" : "pending"
      });
      return { id };
    }),
    /**
     * POST /api/trpc/videos.updateStatus
     * Update a video's processing status (pending → transcribing → analyzing → done).
     */
    updateStatus: protectedProcedure.input(z4.object({
      id: z4.number(),
      status: z4.enum(["pending", "transcribing", "analyzing", "done", "error"]),
      transcript: z4.string().optional()
    })).mutation(async ({ input, ctx }) => {
      const video = await getVideoById(input.id, ctx.user.id);
      if (!video) throw new TRPCError5({ code: "NOT_FOUND" });
      await updateVideo(input.id, { status: input.status, transcript: input.transcript });
      return { success: true };
    }),
    /**
     * POST /api/trpc/videos.host
     *
     * Downloads the source into our own storage so all preview, editing and
     * rendering run against a local file. Returns immediately; the client polls
     * `videos.get` (or `videos.list`) for `hostedStatus`.
     */
    host: protectedProcedure.input(z4.object({
      id: z4.number(),
      /** Download only this time range (seconds). Much faster than full video. */
      startTime: z4.number().min(0).optional(),
      endTime: z4.number().min(0).optional(),
      /** Replace a previously hosted short range for a live custom preview. */
      force: z4.boolean().default(false)
    })).mutation(async ({ input, ctx }) => {
      const video = await getVideoById(input.id, ctx.user.id);
      if (!video) throw new TRPCError5({ code: "NOT_FOUND", message: "Video not found" });
      if (video.hostedStatus === "downloading") {
        return { success: true, hostedStatus: "downloading", hostedUrl: null };
      }
      const wanted = input.startTime != null && input.endTime != null ? { start: input.startTime, end: input.endTime } : null;
      if (wanted && !(wanted.end > wanted.start)) {
        throw new TRPCError5({ code: "BAD_REQUEST", message: "Choose a clip end after its start." });
      }
      const currentPath = localPathFromUrl(video.hostedUrl);
      const existingFile = !wanted && video.hostedStatus === "ready" && currentPath && await fs2.stat(currentPath).catch(() => null);
      if (existingFile?.size && !input.force && !(video.hostedOffset > 0)) {
        return { success: true, hostedStatus: "ready", hostedUrl: video.hostedUrl };
      }
      if (wanted && !input.force) {
        const section = await sectionFor(video, wanted).catch(() => null);
        if (section?.url === video.hostedUrl) {
          return { success: true, hostedStatus: "ready", hostedUrl: section.url };
        }
      }
      const sourceUrl = video.sourceUrl;
      if (!sourceUrl || !/^https?:\/\//i.test(sourceUrl)) {
        throw new TRPCError5({
          code: "BAD_REQUEST",
          message: "This video has no downloadable source URL, so it cannot be hosted."
        });
      }
      /* A range that is already on disk (this clip was opened before, or the
       * background prefetch got to it) switches over at once. */
      const cached = wanted ? await hostVideo({ videoId: video.id, sourceUrl, range: wanted, cacheOnly: true }).catch(() => null) : null;
      if (cached) {
        await updateVideo(video.id, {
          hostedStatus: "ready", hostedUrl: cached.url, hostError: null, hostProgress: 100,
          hostedOffset: cached.offset, width: cached.width || null, height: cached.height || null
        });
        return { success: true, hostedStatus: "ready", hostedUrl: cached.url };
      }
      await updateVideo(video.id, { hostedStatus: "downloading", hostError: null, hostProgress: 0 });
      void (async () => {
        let lastWrite = 0;
        let lastValue = -1;
        const onProgress = (percent) => {
          const now = Date.now();
          if (percent === lastValue || now - lastWrite < 1e3) return;
          lastWrite = now;
          lastValue = percent;
          void updateVideo(video.id, { hostProgress: percent }).catch(() => {
          });
        };
        try {
          const range = input.startTime != null && input.endTime != null ? { start: input.startTime, end: input.endTime } : null;
          const result = await keepAlive(() => updateVideo(video.id, {}), () => hostVideoShared({ videoId: video.id, sourceUrl, range, onProgress }));
          const isLowRes = result.width > 0 && result.height > 0 && (result.width < 1280 || result.height < 720);
          const qualityState = isLowRes ? "LOW_QUALITY_FALLBACK" : "HIGH_QUALITY_SOURCE";
          await updateVideo(video.id, {
            hostedStatus: "ready",
            hostedUrl: result.url,
            hostError: isLowRes ? `Source is ${result.width}x${result.height}. Clip may appear soft when cropped to vertical. Upload original for best quality.` : null,
            hostProgress: 100,
            hostedOffset: result.offset,
            width: result.width || null,
            height: result.height || null,
            /* A selected preview range can begin at 0, but it must never
             * overwrite the original full-source duration with 15 seconds. */
            ...!range && result.duration ? { duration: result.duration } : {}
          });
          console.log(
            `[Host] Video ${video.id} hosted (${Math.round(result.bytes / 1024 / 1024)} MB, ${result.width}x${result.height}, quality=${qualityState}) \u2192 ${result.url}`
          );
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          console.error(`[Host] Video ${video.id} failed: ${msg}`);
          await updateVideo(video.id, {
            hostedStatus: "error",
            hostError: msg.slice(0, 500)
          }).catch(() => {
          });
        }
      })();
      return { success: true, hostedStatus: "downloading", hostedUrl: null };
    }),
    /**
     * POST /api/trpc/videos.prefetch
     * Downloads the given clip ranges in the background, one after another,
     * without changing which range the editor is showing. Opening one of
     * those clips afterwards is then instant.
     */
    /**
     * GET /api/trpc/videos.sections
     * For each clip range: where it can be played from right now, or null if
     * that part of the video is not imported yet. Lets a preview switch
     * between clips at once, without asking for an import it already has.
     */
    sections: protectedProcedure.input(z4.object({
      id: z4.number(),
      ranges: z4.array(z4.object({ startTime: z4.number().min(0), endTime: z4.number().min(0) })).max(12)
    })).query(async ({ input, ctx }) => {
      const video = await getVideoById(input.id, ctx.user.id);
      if (!video) throw new TRPCError5({ code: "NOT_FOUND", message: "Video not found" });
      const sections = [];
      for (const r of input.ranges) {
        const section = await sectionFor(video, { start: r.startTime, end: r.endTime });
        sections.push(section ? { url: section.url, offset: section.offset, duration: section.duration } : null);
      }
      return { sections };
    }),
    /**
     * GET /api/trpc/videos.previewFraming
     * The speaker-following framing a clip of this range will be exported
     * with, so a preview can show it before any clip row exists. Needs the
     * range to be imported already; answers `found: false` otherwise.
     */
    previewFraming: protectedProcedure.input(z4.object({
      id: z4.number(),
      startTime: z4.number().min(0),
      endTime: z4.number().min(0),
      /* "dual" also marks the two-person shots, each with the crop for its
       * top and bottom half, as the Dual Speaker style renders them. */
      style: z4.enum(VIDEO_STYLE_IDS).optional()
    })).query(async ({ input, ctx }) => {
      const none = { found: false, segments: [] };
      const duration = input.endTime - input.startTime;
      if (!(duration > 0) || duration > 600 || process.env.CLIP_MAKER_AUTO_REFRAME === "0") return none;
      const video = await getVideoById(input.id, ctx.user.id);
      if (!video) throw new TRPCError5({ code: "NOT_FOUND", message: "Video not found" });
      const section = await sectionFor(video, { start: input.startTime, end: input.endTime });
      if (!section) return none;
      const mode = input.style === "gaming" ? "facecam" : input.style === "dual" ? "dual" : void 0;
      const key = `${section.path}:${input.startTime}:${input.endTime}:${mode ?? ""}`;
      const known = previewFramings.get(key);
      if (known) return known;
      try {
        const result = await detectFraming(section.path, input.startTime - section.offset, duration, mode);
        /* The preview uses this same plan when Auto finds a facecam. */
        const autoGaming = !mode && result.gamingTimeline ? gamingFraming(result) : null;
        const answer = {
          found: result.found,
          ...(result.gaming ? { gaming: result.gaming } : {}),
          ...(autoGaming?.found ? { autoGaming: { gaming: autoGaming.gaming, segments: autoGaming.segments } } : {}),
          segments: result.segments.map((seg) => seg.dual
            ? { ...seg, dual: seg.dual.map((person) => facePanelCrop(person, result.width, result.height)) }
            : seg)
        };
        if (previewFramings.size >= 200) previewFramings.delete(previewFramings.keys().next().value);
        previewFramings.set(key, answer);
        return answer;
      } catch (error) {
        console.warn("[AutoFrame] preview failed:", String(error.stderr || error.message).slice(0, 300));
        return none;
      }
    }),
    prefetch: protectedProcedure.input(z4.object({
      id: z4.number(),
      ranges: z4.array(z4.object({
        startTime: z4.number().min(0),
        endTime: z4.number().min(0),
        /** The clip's video style, so the framing it will be exported with is worked out too. */
        style: z4.enum(VIDEO_STYLE_IDS).optional()
      })).max(12)
    })).mutation(async ({ input, ctx }) => {
      const video = await getVideoById(input.id, ctx.user.id);
      if (!video) throw new TRPCError5({ code: "NOT_FOUND", message: "Video not found" });
      const sourceUrl = video.sourceUrl;
      if (video.sourceType !== "url" || !sourceUrl || !/^https?:\/\//i.test(sourceUrl)) return { queued: 0 };
      const ranges = input.ranges.filter((r) => r.endTime > r.startTime && r.endTime - r.startTime <= 600);
      void (async () => {
        /* Every clip's part of the video first, so each preview is ready as
         * soon as it can be. */
        const imported = [];
        for (const r of ranges) {
          try {
            const result = await hostVideoShared({ videoId: video.id, sourceUrl, range: { start: r.startTime, end: r.endTime } });
            imported.push({ r, result });
          } catch (error) {
            console.warn(`[Host] Prefetch of ${r.startTime}-${r.endTime}s for video ${video.id} failed: ${String(error?.message ?? error).slice(0, 160)}`);
          }
        }
        /* Then the speaker-following framing the render would work out, with
         * the same file and range so the render finds it already done and only
         * has to encode. The footage and reaction styles find faces their own
         * way when they render, so they are left to that. */
        if (process.env.CLIP_MAKER_AUTO_REFRAME === "0") return;
        for (const { r, result } of imported) {
          const kind = r.style ? splitKind(r.style) : null;
          if (kind && kind !== "dual" && kind !== "gaming") continue;
          const file = localPathFromUrl(result.url);
          if (!file) continue;
          await detectFraming(file, r.startTime - (result.offset ?? 0), r.endTime - r.startTime, kind === "gaming" ? "facecam" : kind === "dual" ? "dual" : void 0)
            .catch((error) => console.warn(`[AutoFrame] Prefetch framing of ${r.startTime}-${r.endTime}s for video ${video.id} failed: ${String(error?.stderr || error?.message || error).slice(0, 160)}`));
        }
      })();
      return { queued: ranges.length };
    })
  }),
  // ─── CLIPS ───────────────────────────────────────────────────────────────
  clips: router({
    /**
     * GET /api/trpc/clips.list
     * Returns all clips for the current user across all videos.
     */
    list: protectedProcedure.query(async ({ ctx }) => {
      return getClipsByUser(ctx.user.id);
    }),
    /**
     * GET /api/trpc/clips.listByVideo
     * Returns all clips for a specific video.
     */
    listByVideo: protectedProcedure.input(z4.object({ videoId: z4.number() })).query(async ({ input, ctx }) => {
      return getClipsByVideo(input.videoId, ctx.user.id);
    }),
    /**
     * POST /api/trpc/clips.create
     * Create a new clip entry from AI highlight detection results.
     */
    create: protectedProcedure.input(z4.object({
      videoId: z4.number(),
      title: z4.string(),
      startTime: z4.number(),
      endTime: z4.number(),
      engagementScore: z4.number().optional(),
      captionsEnabled: z4.boolean().default(false),
      style: z4.enum(VIDEO_STYLE_IDS).optional(),
      autoStyle: z4.literal(true).optional()
    })).mutation(async ({ input, ctx }) => {
      if (!await getVideoById(input.videoId, ctx.user.id)) {
        throw new TRPCError5({ code: "NOT_FOUND", message: "Video not found" });
      }
      const { style, autoStyle, ...fields } = input;
      const id = await createClip({
        ...fields, userId: ctx.user.id, status: "pending",
        ...(style ? { layout: { style, ...(autoStyle ? { auto: true } : {}) } } : {})
      });
      return { id };
    }),
    /**
     * POST /api/trpc/clips.update
     * Live-edit a clip's title and in/out points.
     */
    update: protectedProcedure.input(z4.object({
      id: z4.number(),
      title: z4.string().min(1).optional(),
      startTime: z4.number().min(0).optional(),
      endTime: z4.number().min(0).optional(),
      /** Video style and, for split-screen styles, the lower-panel video. */
      layout: z4.object({
        style: z4.enum(VIDEO_STYLE_IDS),
        backgroundVideoId: z4.number().nullish(),
        auto: z4.literal(true).optional()
      }).nullish(),
      // Reframing set by dragging/zooming the preview.
      zoom: z4.number().min(0.1).max(10).optional(),
      offsetX: z4.number().min(-1).max(1).optional(),
      offsetY: z4.number().min(-1).max(1).optional(),
      scale: z4.number().min(0.1).max(1).optional(),
      barColor: z4.string().regex(/^#[0-9a-f]{6}$/i).optional(),
      textOverlays: z4.array(z4.object({
        id: z4.string().max(100),
        text: z4.string().max(300),
        start: z4.number().min(0),
        end: z4.number().min(0),
        posX: z4.number().min(0).max(1),
        posY: z4.number().min(0).max(1),
        fontSize: z4.number().min(8).max(200),
        color: z4.string().regex(/^#[0-9a-f]{6}$/i),
      })).max(100).optional(),
      /** Burn subtitles into the export, or leave the clip clean. */
      captionsEnabled: z4.boolean().optional(),
      /**
       * Time-varying framing in clip-relative seconds. An empty array clears
       * it back to the single framing above.
       */
      framingSegments: z4.array(z4.object({
        start: z4.number().min(0),
        end: z4.number().min(0),
        zoom: z4.number().min(0.1).max(10),
        offsetX: z4.number().min(-1).max(1),
        offsetY: z4.number().min(-1).max(1),
        /*
         * Framing reached at the end of the segment. When given, the crop
         * moves towards it across the segment rather than holding still,
         * which is what makes a zoom glide instead of snap.
         */
        to: z4.object({
          zoom: z4.number().min(0.1).max(10),
          offsetX: z4.number().min(-1).max(1),
          offsetY: z4.number().min(-1).max(1)
        }).nullish(),
        /** Curve for that movement. */
        ease: z4.enum(["linear", "in", "out", "inOut"]).optional(),
        /*
         * The slice of that curve this segment renders, set when a moving
         * segment has been split so each piece keeps the original pacing.
         */
        easeFrom: z4.number().min(0).max(1).optional(),
        easeTo: z4.number().min(0).max(1).optional(),
        /** "blur": the whole frame on a blurred copy of itself, not a crop. */
        fit: z4.enum(["blur"]).optional()
      })).optional()
    })).mutation(async ({ input, ctx }) => {
      const owned = await getClipsByUser(ctx.user.id);
      const clip = owned.find((c) => c.id === input.id);
      if (!clip) throw new TRPCError5({ code: "NOT_FOUND", message: "Clip not found" });
      const startTime = input.startTime ?? clip.startTime ?? 0;
      const endTime = input.endTime ?? clip.endTime ?? 0;
      if (endTime <= startTime) {
        throw new TRPCError5({ code: "BAD_REQUEST", message: "End time must be after start time" });
      }
      const captionsChanged = input.captionsEnabled != null && input.captionsEnabled !== clip.captionsEnabled;
      const layoutChanged = input.layout !== void 0 && !isDeepStrictEqual(input.layout ?? null, clip.layout ?? null);
      if ((captionsChanged || layoutChanged) && clip.status === "rendering") {
        throw new TRPCError5({ code: "PRECONDITION_FAILED", message: "Wait for this clip to finish rendering before changing its captions or style." });
      }
      await updateClip(input.id, {
        ...input.title !== void 0 ? { title: input.title } : {},
        ...input.startTime !== void 0 ? { startTime } : {},
        ...input.endTime !== void 0 ? { endTime } : {},
        /* Cuts are measured from the clip's start, so moving its edges
         * invalidates them. */
        ...clip.cuts && (Math.abs(startTime - (clip.startTime ?? 0)) > 0.01 || Math.abs(endTime - (clip.endTime ?? 0)) > 0.01) ? { cuts: null } : {},
        ...input.zoom !== void 0 ? { zoom: input.zoom } : {},
        ...input.offsetX !== void 0 ? { offsetX: input.offsetX } : {},
        ...input.offsetY !== void 0 ? { offsetY: input.offsetY } : {},
        ...input.scale !== void 0 ? { scale: input.scale } : {},
        ...input.barColor !== void 0 ? { barColor: input.barColor } : {},
        ...input.textOverlays !== void 0 ? { textOverlays: input.textOverlays } : {},
        ...input.captionsEnabled !== void 0 ? { captionsEnabled: input.captionsEnabled } : {},
        /* Keep the Auto flag so framing can refine the saved recommendation. */
        ...input.layout !== void 0 ? { layout: input.layout ?? null } : {},
        ...(captionsChanged || layoutChanged) && clip.status === "done" ? { status: "pending", downloadUrl: null, errorMessage: null } : {},
        // An empty array means "no timeline", stored as null.
        ...input.framingSegments !== void 0 ? { framingSegments: input.framingSegments.length > 0 ? input.framingSegments : null } : {}
      });
      return { success: true, startTime, endTime };
    }),
    /**
     * POST /api/trpc/clips.render
     *
     * Cuts the clip out of the video we already host, applying the saved
     * zoom/pan crop. Returns immediately; the clip's status moves
     * rendering → done|error and clients poll `clips.list`.
     *
     * Requires the video to be hosted first (`videos.host`).
     */
    render: protectedProcedure.input(z4.object({
      id: z4.number(),
      // Allow the caller to render the framing currently on screen without
      // needing a separate save round-trip.
      zoom: z4.number().min(0.1).max(10).optional(),
      offsetX: z4.number().min(-1).max(1).optional(),
      offsetY: z4.number().min(-1).max(1).optional(),
      /** Top-and-bottom letterbox color used by horizontal zoom-out. */
      barColor: z4.string().regex(/^#[0-9a-fA-F]{6}$/).optional(),
      /** Overrides the clip's saved setting for this render. */
      captionsEnabled: z4.boolean().optional(),
      /** Optimized intermediate profile used only by the ranked-video builder. */
      renderProfile: z4.enum(["top5"]).optional()
    })).mutation(async ({ input, ctx }) => {
      const owned = await getClipsByUser(ctx.user.id);
      const clip = owned.find((c) => c.id === input.id);
      if (!clip) throw new TRPCError5({ code: "NOT_FOUND", message: "Clip not found" });
      if (clip.startTime == null || clip.endTime == null || clip.endTime <= clip.startTime) {
        throw new TRPCError5({ code: "BAD_REQUEST", message: "Set a valid start and end time before rendering." });
      }
      const captionsEnabled = input.captionsEnabled ?? clip.captionsEnabled ?? true;
      const renderProfile = input.renderProfile === "top5" ? "top5" : "standard";
      const video = await getVideoById(clip.videoId, ctx.user.id);
      if (!video) throw new TRPCError5({ code: "NOT_FOUND", message: "This clip's video no longer exists." });
      /* Fetched back from the storage bucket when this instance lacks it. */
      const hostedPath = (video.hostedStatus === "ready" && await ensureLocalMedia(video.hostedUrl)) || localPathFromUrl(video.hostedUrl);
      const hostedFile = video.hostedStatus === "ready" && hostedPath && await fs2.stat(hostedPath).catch(() => null);
      const hostedDuration = hostedFile?.size ? await previewDuration(hostedPath, hostedFile) : null;
      const hostedStart = video.hostedOffset ?? 0;
      const coversClip = hostedDuration && hostedStart <= clip.startTime + 0.15
        && hostedStart + hostedDuration >= clip.endTime - 0.15;
      if (!hostedFile?.size || (video.sourceType === "url" && !coversClip)) {
        /*
         * Auto-import just this clip's range at full quality.
         * Much faster than downloading the entire video.
         */
        /* Another part of this video may be importing right now (the editor
         * preview, the background prefetch, another clip's render). That is
         * fine: every clip fetches its own range, and a range already being
         * fetched is shared rather than downloaded twice. */
        const sourceUrl = video.sourceUrl;
        if (!sourceUrl || !/^https?:\/\//i.test(sourceUrl)) {
          throw new TRPCError5({ code: "BAD_REQUEST", message: "No downloadable source URL for this video." });
        }
        console.log(`[Render] Auto-importing clip range ${clip.startTime}-${clip.endTime}s for clip ${clip.id}...`);
        await updateVideo(video.id, { hostedStatus: "downloading", hostError: null, hostProgress: 0 });
        try {
          const result = await keepAlive(() => updateVideo(video.id, {}), () => hostVideoShared({
            videoId: video.id,
            sourceUrl,
            range: { start: clip.startTime, end: clip.endTime },
            maxHeight: 2160,
            onProgress: (pct) => { void updateVideo(video.id, { hostProgress: pct }).catch(() => {}); }
          }));
          await updateVideo(video.id, {
            hostedStatus: "ready",
            hostedUrl: result.url,
            hostProgress: 100,
            hostedOffset: result.offset,
            width: result.width || null,
            height: result.height || null,
          });
          console.log(`[Render] Auto-import done: ${Math.round(result.bytes / 1024 / 1024)}MB ${result.width}x${result.height}`);
          var actualHostedPath = localPathFromUrl(result.url);
          var actualHostedOffset = result.offset;
        } catch (importErr) {
          const msg = importErr instanceof Error ? importErr.message : String(importErr);
          await updateVideo(video.id, { hostedStatus: "error", hostError: msg.slice(0, 500) }).catch(() => {});
          throw new TRPCError5({ code: "INTERNAL_SERVER_ERROR", message: `Auto-import failed: ${msg}` });
        }
      } else {
        var actualHostedPath = hostedPath;
        var actualHostedOffset = video.hostedOffset ?? 0;
      }
      const crop = {
        zoom: input.zoom ?? clip.zoom ?? DEFAULT_CROP.zoom,
        offsetX: input.offsetX ?? clip.offsetX ?? DEFAULT_CROP.offsetX,
        offsetY: input.offsetY ?? clip.offsetY ?? DEFAULT_CROP.offsetY,
        barColor: input.barColor ?? clip.barColor ?? "#000000"
      };
      await updateClip(clip.id, {
        status: "rendering",
        errorMessage: null,
        zoom: crop.zoom,
        offsetX: crop.offsetX,
        offsetY: crop.offsetY,
        captionsEnabled
      });
      void keepAlive(() => updateClip(clip.id, {}), async () => {
        let finalCaptions = null;
        /* Out here so the re-import retry below renders the same style (it
         * referred to a `layout` it could not see). */
        let layout = null;
        try {
          const savedCaptions = captionsEnabled ? await getSubtitleByClip(clip.id) : null;
          finalCaptions = captionsEnabled ? captionsForClip(clip, video, savedCaptions) : null;
          let spokenLanguage = video.captionLanguage;
          if (captionsEnabled && !finalCaptions && actualHostedPath) {
            let audioPath;
            try {
              const seekStart = Math.max(0, clip.startTime - actualHostedOffset);
              const duration = clip.endTime - clip.startTime;
              audioPath = await extractAudioRange(actualHostedPath, seekStart, duration);
              const { words, language } = await transcribeWords(audioPath, video.captionLanguage);
              if (language) spokenLanguage = language;
              if (words.length) {
                finalCaptions = { words, style: savedCaptions?.style ?? DEFAULT_CAPTION_STYLE };
                await upsertSubtitle({
                  clipId: clip.id,
                  userId: ctx.user.id,
                  words: words.map(word => ({ ...word, start: word.start + clip.startTime, end: word.end + clip.startTime })),
                });
                await recordSttUsage(video.id, duration);
              }
            } catch (error) {
              console.warn("[Render] Local Whisper failed:", String(error.stderr || error.message).slice(0, 600));
            } finally {
              if (audioPath) await cleanupAudio(audioPath);
            }
          }
          if (finalCaptions?.style?.captionLanguage) {
            try {
              finalCaptions = await translateClipCaptions(finalCaptions, spokenLanguage);
            } catch (error) {
              console.warn(`[Render] Clip ${clip.id} caption translation failed (status=${error?.status ?? error?.name ?? "unknown"}).`);
              throw new MediaError("Couldn’t translate this clip’s captions. Try rendering again.");
            }
          }
          if (captionsEnabled && !finalCaptions) {
            console.warn(
              `[Render] Clip ${clip.id} has no captions to burn in (video ${video.id} transcript ${video.transcript ? "present" : "missing"})`
            );
          }
          /* AI reframing without a click: a clip still on the default centre
           * crop gets the speaker-following framing before it is rendered. */
          layout = await resolveLayout(clip, ctx.user.id, actualHostedPath, actualHostedOffset);
          let framingSegments = clip.framingSegments;
          const untouched = (!Array.isArray(framingSegments) || framingSegments.length === 0)
            && crop.zoom === 1 && crop.offsetX === 0 && crop.offsetY === 0;
          const checkAutoGaming = allowsAutoGaming(clip.layout) && (clip.layout?.auto === true || untouched);
          /* Split styles with a framing plan have already analysed the clip. */
          if ((untouched || checkAutoGaming) && !layout?.segments && renderProfile === "standard" && process.env.CLIP_MAKER_AUTO_REFRAME !== "0") {
            try {
              const auto = await detectFraming(actualHostedPath, clip.startTime - actualHostedOffset, clip.endTime - clip.startTime);
              const autoGaming = checkAutoGaming && auto.gamingTimeline ? gamingFraming(auto) : null;
              if (autoGaming?.found) {
                layout = { style: "gaming", gaming: autoGaming.gaming, segments: autoGaming.segments };
                console.log(`[Render] Clip ${clip.id}: facecam found, rendering as Facecam + Gameplay.`);
              } else if (untouched && auto.found) {
                framingSegments = auto.segments;
                await updateClip(clip.id, { framingSegments });
                console.log(`[Render] Clip ${clip.id}: auto-reframed across ${auto.shots} shot(s).`);
              }
            } catch (error) {
              console.warn(`[Render] Clip ${clip.id}: auto-reframe skipped (${String(error.stderr || error.message).slice(0, 160)}).`);
            }
          }
          const sharper = renderProfile === "standard"
            ? await sharperSectionFor(video, clip, actualHostedPath)
            : null;
          const result = await renderClipFromHosted({
            clipId: clip.id,
            hostedPath: sharper?.path ?? actualHostedPath,
            startTime: clip.startTime,
            endTime: clip.endTime,
            hostedOffset: sharper?.offset ?? actualHostedOffset,
            crop,
            // Time-varying framing, when the clip has a timeline.
            segments: framingSegments,
            scale: clip.scale,
            barColor: crop.barColor,
            textOverlays: clip.textOverlays,
            cuts: clip.cuts,
            layout,
            captions: finalCaptions,
            renderProfile
          });
          /* Into the bucket before it counts as done, so whichever instance
           * the player reaches can hand it out. */
          await storeMedia(result.url);
          await updateClip(clip.id, {
            status: "done",
            downloadUrl: result.url,
            // Surface a font substitution as a visible note rather than
            // letting the export silently disagree with the preview.
            errorMessage: result.fontWarning ?? null
          });
          console.log(`[Render] Clip ${clip.id} ready (${Math.round(result.bytes / 1024)} KB) \u2192 ${result.url}`);
          /* Quality metadata logging */
          console.log("[Render quality]", JSON.stringify({
            clipId: clip.id,
            input: { width: video.width, height: video.height },
            output: { bytes: result.bytes, url: result.url },
            zoom: crop.zoom,
            isLowResSource: !!(video.width && video.height && (video.width < 1280 || video.height < 720))
          }));
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          /* If the clip is beyond the current import, re-import just this clip's range and retry */
          if (msg.startsWith("CLIP_BEYOND_IMPORT:")) {
            const sourceUrl = video.sourceUrl;
            if (sourceUrl && /^https?:\/\//i.test(sourceUrl)) {
              console.log(`[Render] Clip ${clip.id} beyond current import — re-importing range ${clip.startTime}-${clip.endTime}s`);
              try {
                await updateVideo(video.id, { hostedStatus: "downloading", hostProgress: 0 });
                const reResult = await hostVideo({
                  videoId: video.id,
                  sourceUrl,
                  range: { start: clip.startTime, end: clip.endTime },
                  maxHeight: 2160,
                  onProgress: () => {}
                });
                await updateVideo(video.id, {
                  hostedStatus: "ready",
                  hostedUrl: reResult.url,
                  hostProgress: 100,
                  hostedOffset: reResult.offset,
                  width: reResult.width || null,
                  height: reResult.height || null,
                });
                const reHostedPath = localPathFromUrl(reResult.url);
                const reResult2 = await renderClipFromHosted({
                  clipId: clip.id,
                  hostedPath: reHostedPath,
                  startTime: clip.startTime,
                  endTime: clip.endTime,
                  hostedOffset: reResult.offset,
                  crop,
                  segments: clip.framingSegments,
                  scale: clip.scale,
                  barColor: crop.barColor,
                  textOverlays: clip.textOverlays,
            cuts: clip.cuts,
            layout,
                  captions: finalCaptions,
                  renderProfile
                });
                await storeMedia(reResult2.url);
                await updateClip(clip.id, {
                  status: "done",
                  downloadUrl: reResult2.url,
                  errorMessage: reResult2.fontWarning ?? null
                });
                console.log(`[Render] Clip ${clip.id} ready after re-import (${Math.round(reResult2.bytes / 1024)} KB)`);
                return;
              } catch (reErr) {
                const reMsg = reErr instanceof Error ? reErr.message : String(reErr);
                console.error(`[Render] Clip ${clip.id} re-import+render failed: ${reMsg}`);
                await updateClip(clip.id, { status: "error", errorMessage: reMsg.slice(0, 500) }).catch(() => {});
                return;
              }
            }
          }
          console.error(`[Render] Clip ${clip.id} failed: ${msg}`);
          await updateClip(clip.id, { status: "error", errorMessage: msg.slice(0, 500) }).catch(() => {
          });
        }
      });
      return { success: true, status: "rendering" };
    }),
    /**
     * POST /api/trpc/clips.transcribe
     *
     * Runs speech-to-text over the clip's own audio and stores the resulting
     * word timings, giving captions that track the speech.
     *
     * This is preferred over a source caption track: those repeat words in
     * rolling cues and their timings mark publication, not speech, so captions
     * appear in silence and linger after the speaker stops.
     */
    transcribe: protectedProcedure.input(z4.object({
      id: z4.number(),
      language: captionLanguageInput.optional(),
      /**
       * Transcribe even though the video has subtitles switched off, and turn
       * them on. Used by the explicit "generate transcript now" action.
       */
      force: z4.boolean().default(false)
    })).mutation(async ({ input, ctx }) => {
      const clip = await getClipById(input.id, ctx.user.id);
      if (!clip) throw new TRPCError5({ code: "NOT_FOUND", message: "Clip not found" });
      if (clip.startTime == null || clip.endTime == null || clip.endTime <= clip.startTime) {
        throw new TRPCError5({ code: "BAD_REQUEST", message: "Set a valid start and end time first." });
      }
      const video = await getVideoById(clip.videoId, ctx.user.id);
      const section = video && await sectionFor(video, { start: clip.startTime, end: clip.endTime });
      if (!section) {
        throw new TRPCError5({
          code: "PRECONDITION_FAILED",
          message: "Prepare the clip preview first so transcription can read the right audio."
        });
      }
      if (!video.transcriptionEnabled && !input.force) {
        throw new TRPCError5({
          code: "PRECONDITION_FAILED",
          message: "Subtitles are turned off for this video. Enable them to transcribe."
        });
      }
      const localStart = Math.max(0, clip.startTime - section.offset);
      const duration = clip.endTime - clip.startTime;
      let audioPath = null;
      try {
        audioPath = await extractAudioRange(section.path, localStart, duration);
        const local = await transcribeWords(audioPath, input.language ?? video.captionLanguage);
        if (!local.words.length) {
          throw new TRPCError5({ code: "BAD_REQUEST", message: "No speech was detected in this clip." });
        }
        const words = local.words.map(word => ({
          ...word, start: word.start + clip.startTime, end: word.end + clip.startTime
        }));
        await upsertSubtitle({ clipId: clip.id, userId: ctx.user.id, words });
        await recordSttUsage(video.id, duration);
        if (input.force && !video.transcriptionEnabled) {
          await updateVideo(video.id, { transcriptionEnabled: true });
        }
        return { success: true, wordCount: words.length, timed: true, text: local.text, words };
      } catch (error) {
        if (error instanceof TRPCError5) throw error;
        console.warn("[STT] Clip speech recognition failed:", String(error.stderr || error.message).slice(0, 600));
        throw new TRPCError5({ code: "INTERNAL_SERVER_ERROR", message: "Couldn’t transcribe this clip. Try again." });
      } finally {
        if (audioPath) await cleanupAudio(audioPath);
      }
    }),
    /**
     * POST /api/trpc/clips.delete
     * Removes a clip, its subtitles, and its rendered file.
     */
    /**
     * POST /api/trpc/clips.autoFrame
     * Chooses the 9:16 framing for a clip by following the speaker's face
     * (scripts/auto_frame.py) and stores it as the clip's framing timeline.
     */
    /**
     * POST /api/trpc/clips.tighten
     * Finds dead air and filler sounds from the clip's word timings and stores
     * them as jump cuts. `enabled: false` removes the cuts again.
     */
    tighten: protectedProcedure.input(z4.object({ id: z4.number(), enabled: z4.boolean().default(true) })).mutation(async ({ input, ctx }) => {
      const clip = await getClipById(input.id, ctx.user.id);
      if (!clip) throw new TRPCError5({ code: "NOT_FOUND", message: "Clip not found" });
      const duration = (clip.endTime ?? 0) - (clip.startTime ?? 0);
      const rerender = clip.status === "done" ? { status: "pending", downloadUrl: null, errorMessage: null } : {};
      if (!input.enabled) {
        if (clip.cuts) await updateClip(clip.id, { cuts: null, ...rerender });
        return { cuts: [], removedSeconds: 0, duration };
      }
      const video = await getVideoById(clip.videoId, ctx.user.id);
      const saved = await getSubtitleByClip(clip.id);
      const timed = Array.isArray(saved?.words) && saved.words.length ? saved.words : video?.transcriptWords;
      const words = (Array.isArray(timed) ? timed : [])
        .map((w) => ({ word: w.word, start: w.start - clip.startTime, end: w.end - clip.startTime }))
        .filter((w) => w.end > 0 && w.start < duration);
      /* The sound track has a say as well (server/auto-editor.mjs): a pause
       * is cut only where nothing as loud as speech is heard in it, so the
       * laugh after a punchline stays. Without it, the words decide alone. */
      let sound = null;
      if (video?.hostedStatus === "ready" && clip.startTime >= (video.hostedOffset ?? 0) - 0.15) {
        try {
          const hostedPath = await ensureLocalMedia(video.hostedUrl);
          sound = await withinBudget(soundActivity({
            file: hostedPath, offset: Math.max(0, clip.startTime - (video.hostedOffset ?? 0)), duration, timeout: 40000
          }), 45000);
        } catch (error) {
          console.warn(`[Sound] Clip ${clip.id} was tightened from its words only: ${String(error?.message ?? error).slice(0, 160)}`);
        }
      }
      if (words.length < 2 && !sound) {
        throw new TRPCError5({ code: "PRECONDITION_FAILED", message: "This clip has no word timings yet. Turn on captions or transcribe it first, then tighten." });
      }
      const cuts = detectCuts(words, duration, { loud: sound?.loud, audible: sound?.audible });
      await updateClip(clip.id, { cuts: cuts.length ? cuts : null, ...(cuts.length || clip.cuts ? rerender : {}) });
      return {
        cuts, removedSeconds: Math.round(cutSeconds(cuts) * 10) / 10, duration,
        /* Pauses left alone because something was heard in them. */
        soundChecked: Boolean(sound), keptMoments: sound ? protectedMoments(words, duration, sound.loud) : 0
      };
    }),
    autoFrame: protectedProcedure.input(z4.object({ id: z4.number() })).mutation(async ({ input, ctx }) => {
      const clip = await getClipById(input.id, ctx.user.id);
      if (!clip) throw new TRPCError5({ code: "NOT_FOUND", message: "Clip not found" });
      const video = await getVideoById(clip.videoId, ctx.user.id);
      const hostedPath = video?.hostedStatus === "ready" ? await ensureLocalMedia(video.hostedUrl) : null;
      const meta = hostedPath ? await probeMedia(hostedPath).catch(() => null) : null;
      const offset = video?.hostedOffset ?? 0;
      const duration = (clip.endTime ?? 0) - (clip.startTime ?? 0);
      if (!meta || !(duration > 0) || clip.startTime < offset - 0.15 || clip.endTime > offset + meta.duration + 0.15) {
        throw new TRPCError5({ code: "PRECONDITION_FAILED", message: "Import the video for this clip first, then reframe it." });
      }
      let result;
      try {
        result = await detectFraming(hostedPath, clip.startTime - offset, duration);
      } catch (error) {
        console.warn("[AutoFrame] failed:", String(error.stderr || error.message).slice(0, 400));
        throw new TRPCError5({ code: "INTERNAL_SERVER_ERROR", message: "AI reframing could not analyse this clip. The server needs Python with numpy and onnxruntime." });
      }
      /* Too few faces to trust: leave the user's framing alone. */
      if (result.found) {
        await updateClip(clip.id, { framingSegments: result.segments, zoom: 1, offsetX: 0, offsetY: 0 });
      }
      return result;
    }),
    delete: protectedProcedure.input(z4.object({ id: z4.number() })).mutation(async ({ input, ctx }) => {
      const clip = await getClipById(input.id, ctx.user.id);
      if (!clip) throw new TRPCError5({ code: "NOT_FOUND", message: "Clip not found" });
      const rendered = mediaRef(clip.downloadUrl);
      if (rendered?.kind === "clip" && rendered.name.startsWith(`clip-${clip.id}-`)) {
        const renderedPath = resolveMediaPath(rendered.kind, rendered.name);
        await fsp.rm(renderedPath, { force: true }).catch((err) => {
          console.warn(`[Clips] Could not delete ${renderedPath}: ${String(err)}`);
        });
        await removeStored(rendered.kind, rendered.name);
      }
      await deleteClip(clip.id);
      return { success: true };
    }),
    /**
     * POST /api/trpc/clips.updateStatus
     * Update a clip's rendering status and optional download URL.
     */
    updateStatus: protectedProcedure.input(z4.object({
      id: z4.number(),
      status: z4.enum(["pending", "rendering", "done", "error"]),
      downloadUrl: z4.string().optional(),
      thumbnailUrl: z4.string().optional()
    })).mutation(async ({ input, ctx }) => {
      const clip = await getClipById(input.id, ctx.user.id);
      if (!clip) throw new TRPCError5({ code: "NOT_FOUND", message: "Clip not found" });
      const media = mediaRef(input.downloadUrl);
      if (media && (media.kind !== "clip" || !media.name.startsWith(`clip-${clip.id}-`))) {
        throw new TRPCError5({ code: "BAD_REQUEST", message: "This media belongs to a different clip." });
      }
      await updateClip(input.id, { status: input.status, downloadUrl: input.downloadUrl, thumbnailUrl: input.thumbnailUrl });
      return { success: true };
    })
  }),
  // ─── TOP 5 RANKED VIDEO ─────────────────────────────────────────────────
  top5: router({
    compose: protectedProcedure.input(z4.object({
      entries: z4.array(z4.object({
        clipId: z4.number().int().positive(),
        rank: z4.number().int().min(1).max(99),
        title: z4.string().max(72).default(""),
        showNumber: z4.boolean().default(true),
        showTitle: z4.boolean().default(true),
        numberPosition: z4.object({ x: z4.number().min(0).max(1), y: z4.number().min(0).max(1) }).optional(),
        titlePosition: z4.object({ x: z4.number().min(0).max(1), y: z4.number().min(0).max(1) }).optional(),
        accentColor: z4.string().max(16).default("#a3e635"),
        numberSize: z4.number().min(42).max(220).default(96),
        titleSize: z4.number().min(24).max(112).default(56)
      })).min(1).max(5)
    })).mutation(async ({ input, ctx }) => {
      const owned = await getClipsByUser(ctx.user.id);
      const entries = input.entries.map((entry) => {
        const clip = owned.find((item) => item.id === entry.clipId);
        if (!clip || clip.status !== "done" || !clip.downloadUrl) {
          throw new TRPCError5({ code: "PRECONDITION_FAILED", message: `Rank ${entry.rank} is not rendered yet. Render each selected clip before creating the Top 5 video.` });
        }
        const clipDuration = (clip.endTime ?? 0) - (clip.startTime ?? 0);
        if (!Number.isFinite(clipDuration) || clipDuration <= 0 || clipDuration > 15.1) {
          throw new TRPCError5({ code: "BAD_REQUEST", message: `Rank ${entry.rank} must use a clip of 15 seconds or less.` });
        }
        return { ...entry, downloadUrl: clip.downloadUrl };
      }).sort((a, b) => b.rank - a.rank);
      const result = await renderTop5Countdown(entries);
      await storeMedia(result.url);
      console.log(`[Top5] Rendered ${entries.length} ranked clips (${Math.round(result.bytes / 1024 / 1024)} MB) → ${result.url}`);
      return { success: true, ...result };
    })
  }),
  // ─── SUBTITLES ───────────────────────────────────────────────────────────
  subtitles: router({
    /**
     * GET /api/trpc/subtitles.get
     * Returns subtitle data for a specific clip.
     */
    get: protectedProcedure.input(z4.object({ clipId: z4.number() })).query(async ({ input, ctx }) => {
      if (!await getClipById(input.clipId, ctx.user.id)) {
        throw new TRPCError5({ code: "NOT_FOUND", message: "Clip not found" });
      }
      return await getSubtitleByClip(input.clipId) ?? null;
    }),
    /**
     * POST /api/trpc/subtitles.save
     * Save or update subtitle words and style settings for a clip.
     */
    save: protectedProcedure.input(z4.object({
      clipId: z4.number(),
      invalidateRender: z4.boolean().default(false),
      words: z4.array(z4.object({
        word: z4.string(),
        start: z4.number(),
        end: z4.number(),
        speaker: z4.string().max(4).optional(),
        // Per-caption position override, percent of frame (0-100).
        posX: z4.number().min(0).max(100).optional(),
        posY: z4.number().min(0).max(100).optional()
      })).optional(),
      style: z4.object({
        captionLanguage: titleLanguageInput.optional(),
        preset: z4.enum(CAPTION_PRESET_IDS).optional(),
        uppercase: z4.boolean().optional(),
        font: z4.string().optional(),
        fontSize: z4.number().optional(),
        color: z4.string().optional(),
        highlightColor: z4.string().optional(),
        position: z4.enum(["top", "center", "bottom"]).optional(),
        outline: z4.boolean().optional(),
        /**
         * Free position as a percentage of the frame. Stored instead of pixels
         * so it renders identically at any output size or aspect ratio.
         */
        posX: z4.number().min(0).max(100).optional(),
        posY: z4.number().min(0).max(100).optional(),
        /** Settings chosen by hand, which the clip's video style leaves alone. */
        own: z4.array(z4.enum(OWNABLE_CAPTION_FIELDS)).max(OWNABLE_CAPTION_FIELDS.length).optional()
      }).optional()
    })).mutation(async ({ input, ctx }) => {
      const clip = await getClipById(input.clipId, ctx.user.id);
      if (!clip) {
        throw new TRPCError5({ code: "NOT_FOUND", message: "Clip not found" });
      }
      const saved = input.style ? await getSubtitleByClip(input.clipId) : null;
      const style = input.style ? { ...input.style } : void 0;
      if (style && !input.invalidateRender && style.captionLanguage == null && saved?.style?.captionLanguage) {
        style.captionLanguage = saved.style.captionLanguage;
      }
      if (style) {
        if (style.captionLanguage === "auto") delete style.captionLanguage;
        for (const key of Object.keys(style)) if (style[key] === void 0) delete style[key];
      }
      const changed = style != null && !isDeepStrictEqual(saved?.style, style);
      if (input.invalidateRender && changed && clip.status === "rendering") {
        throw new TRPCError5({ code: "PRECONDITION_FAILED", message: "Wait for this clip to finish rendering before changing its captions." });
      }
      await upsertSubtitle({ clipId: input.clipId, userId: ctx.user.id, words: input.words, style });
      if (input.invalidateRender && changed && clip.status === "done") {
        await updateClip(clip.id, { status: "pending", downloadUrl: null, errorMessage: null });
      }
      return { success: true, changed };
    })
  })
});

// server/_core/context.ts
async function createContext(opts) {
  let user = null;
  try {
    user = await sdk.authenticateRequest(opts.req);
  } catch (error) {
    user = null;
  }
  return {
    req: opts.req,
    res: opts.res,
    user
  };
}

// server/_core/vite.ts
import express from "express";
import fs8 from "fs";
import { nanoid as nanoid2 } from "nanoid";
import path7 from "path";
import { createServer as createViteServer } from "vite";

// vite.config.ts
import { jsxLocPlugin } from "@builder.io/vite-plugin-jsx-loc";
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import fs7 from "node:fs";
import path6 from "node:path";
import { defineConfig } from "vite";
import { vitePluginManusRuntime } from "vite-plugin-manus-runtime";
var PROJECT_ROOT = import.meta.dirname;
var LOG_DIR = path6.join(PROJECT_ROOT, ".manus-logs");
var MAX_LOG_SIZE_BYTES = 1 * 1024 * 1024;
var TRIM_TARGET_BYTES = Math.floor(MAX_LOG_SIZE_BYTES * 0.6);
function ensureLogDir() {
  if (!fs7.existsSync(LOG_DIR)) {
    fs7.mkdirSync(LOG_DIR, { recursive: true });
  }
}
function trimLogFile(logPath, maxSize) {
  try {
    if (!fs7.existsSync(logPath) || fs7.statSync(logPath).size <= maxSize) {
      return;
    }
    const lines = fs7.readFileSync(logPath, "utf-8").split("\n");
    const keptLines = [];
    let keptBytes = 0;
    const targetSize = TRIM_TARGET_BYTES;
    for (let i = lines.length - 1; i >= 0; i--) {
      const lineBytes = Buffer.byteLength(`${lines[i]}
`, "utf-8");
      if (keptBytes + lineBytes > targetSize) break;
      keptLines.unshift(lines[i]);
      keptBytes += lineBytes;
    }
    fs7.writeFileSync(logPath, keptLines.join("\n"), "utf-8");
  } catch {
  }
}
function writeToLogFile(source, entries) {
  if (entries.length === 0) return;
  ensureLogDir();
  const logPath = path6.join(LOG_DIR, `${source}.log`);
  const lines = entries.map((entry) => {
    const ts = (/* @__PURE__ */ new Date()).toISOString();
    return `[${ts}] ${JSON.stringify(entry)}`;
  });
  fs7.appendFileSync(logPath, `${lines.join("\n")}
`, "utf-8");
  trimLogFile(logPath, MAX_LOG_SIZE_BYTES);
}
function vitePluginManusDebugCollector() {
  return {
    name: "manus-debug-collector",
    transformIndexHtml(html) {
      if (process.env.NODE_ENV === "production") {
        return html;
      }
      return {
        html,
        tags: [
          {
            tag: "script",
            attrs: {
              src: "/__manus__/debug-collector.js",
              defer: true
            },
            injectTo: "head"
          }
        ]
      };
    },
    configureServer(server) {
      server.middlewares.use("/__manus__/logs", (req, res, next) => {
        if (req.method !== "POST") {
          return next();
        }
        const handlePayload = (payload) => {
          if (payload.consoleLogs?.length > 0) {
            writeToLogFile("browserConsole", payload.consoleLogs);
          }
          if (payload.networkRequests?.length > 0) {
            writeToLogFile("networkRequests", payload.networkRequests);
          }
          if (payload.sessionEvents?.length > 0) {
            writeToLogFile("sessionReplay", payload.sessionEvents);
          }
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ success: true }));
        };
        const reqBody = req.body;
        if (reqBody && typeof reqBody === "object") {
          try {
            handlePayload(reqBody);
          } catch (e) {
            res.writeHead(400, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ success: false, error: String(e) }));
          }
          return;
        }
        let body = "";
        req.on("data", (chunk) => {
          body += chunk.toString();
        });
        req.on("end", () => {
          try {
            const payload = JSON.parse(body);
            handlePayload(payload);
          } catch (e) {
            res.writeHead(400, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ success: false, error: String(e) }));
          }
        });
      });
    }
  };
}
var plugins = [react(), tailwindcss(), jsxLocPlugin(), vitePluginManusRuntime(), vitePluginManusDebugCollector()];
var vite_config_default = defineConfig({
  plugins,
  resolve: {
    alias: {
      "@": path6.resolve(import.meta.dirname, "client", "src"),
      "@shared": path6.resolve(import.meta.dirname, "shared"),
      "@assets": path6.resolve(import.meta.dirname, "attached_assets")
    }
  },
  envDir: path6.resolve(import.meta.dirname),
  root: path6.resolve(import.meta.dirname, "client"),
  publicDir: path6.resolve(import.meta.dirname, "client", "public"),
  build: {
    outDir: path6.resolve(import.meta.dirname, "dist/public"),
    emptyOutDir: true
  },
  server: {
    host: true,
    allowedHosts: [
      ".manuspre.computer",
      ".manus.computer",
      ".manus-asia.computer",
      ".manuscomputer.ai",
      ".manusvm.computer",
      "localhost",
      "127.0.0.1"
    ],
    fs: {
      strict: true,
      deny: ["**/.*"]
    }
  }
});

// server/_core/vite.ts
async function setupVite(app, server) {
  const serverOptions = {
    middlewareMode: true,
    hmr: { server },
    allowedHosts: true
  };
  const vite = await createViteServer({
    ...vite_config_default,
    configFile: false,
    server: serverOptions,
    appType: "custom"
  });
  app.use(vite.middlewares);
  app.use("*", async (req, res, next) => {
    const url = req.originalUrl;
    try {
      const clientTemplate = path7.resolve(
        import.meta.dirname,
        "../..",
        "client",
        "index.html"
      );
      let template = await fs8.promises.readFile(clientTemplate, "utf-8");
      template = template.replace(
        `src="/src/main.tsx"`,
        `src="/src/main.tsx?v=${nanoid2()}"`
      );
      const page = await vite.transformIndexHtml(url, template);
      res.status(200).set({ "Content-Type": "text/html" }).end(page);
    } catch (e) {
      vite.ssrFixStacktrace(e);
      next(e);
    }
  });
}
function serveStatic(app) {
  const distPath = process.env.NODE_ENV === "development" ? path7.resolve(import.meta.dirname, "../..", "dist", "public") : path7.resolve(import.meta.dirname, "public");
  if (!fs8.existsSync(distPath)) {
    console.error(
      `Could not find the build directory: ${distPath}, make sure to build the client first`
    );
  }
  app.use(express.static(distPath));
  app.use("*", (req, res) => {
    /* The app's own pages get the page. Any other address still gets it (the
     * app shows its "not found" screen) but with a 404, so the probes that
     * scanners send for /etc/passwd and the like are not answered "200 OK". */
    const page = /^\/(?:$|login\/?$|register\/?$|404\/?$|dashboard(?:\/|$))/.test(req.originalUrl.split("?")[0]);
    res.status(page ? 200 : 404).sendFile(path7.resolve(distPath, "index.html"));
  });
}

// server/_core/index.ts
function isPortAvailable(port, host) {
  return new Promise((resolve) => {
    const server = net.createServer();
    server.listen(port, host, () => {
      server.close(() => resolve(true));
    });
    server.on("error", () => resolve(false));
  });
}
async function findAvailablePort(startPort, host) {
  for (let port = startPort; port < startPort + 20; port++) {
    if (await isPortAvailable(port, host)) {
      return port;
    }
  }
  throw new Error(`No available port found starting from ${startPort}`);
}
async function startServer() {
  const app = express2();
  const server = createServer(app);
  /* Cloud Run keeps /healthz for itself on the public URL (it answers 404
   * there), so /health is the path to give the host's health check. */
  app.get(["/health", "/healthz"], (_req, res) => res.json({ status: "ok" }));
  registerSupabaseAuth(app, supabaseAuth, { linkUser: linkSupabaseUser, setSession: setWebSession });
  registerYouTubeWorker(app);
  registerSocialPublishing(app, {
    authenticate: req => sdk.authenticateRequest(req),
    getClip: getClipById,
    getClipPath: async clip => await ensureLocalMedia(clip.downloadUrl) ?? localPathFromUrl(clip.downloadUrl),
    probeMedia,
    getPublicClipUrl: async clip => {
      const ref = mediaRef(clip.downloadUrl);
      if (!ref || !storageEnabled() || !(await storeMedia(clip.downloadUrl))) return null;
      return signedLink(ref.kind, ref.name);
    }
  });
  app.use("/api/native/youtube", express2.json({ limit: "2kb" }));
  registerNativeYouTube(app, { findYtDlp, findFfmpeg });
  app.use(express2.json({ limit: "50mb" }));
  app.use(express2.urlencoded({ limit: "50mb", extended: true }));
  registerStorageProxy(app);
  registerOAuthRoutes(app);
  registerMediaRoutes(app);
  registerMediaUpload(app, {
    authenticate: req => sdk.authenticateRequest(req),
    ensureDirs, findFfmpeg, probeMedia, transcribe: transcribeWords,
    /* An uploaded file is the only copy of that video: keep one in the
     * storage bucket too. */
    storeVideo: async (data) => {
      const id = await createVideo(data);
      await storeMedia(data.hostedUrl, { duration: data.duration, width: data.width, height: data.height });
      return id;
    },
    videoDirectory: VIDEOS_DIR, workDirectory: RENDER_TMP_DIR
  });
  registerReelRoutes(app, {
    authenticate: req => sdk.authenticateRequest(req),
    findFfmpeg, probeMedia, fontsDirectory: FONTS_DIR,
    getClipPath: async (id, userId) => {
      const clip = await getClipById(id, userId);
      return clip?.status === "done" ? await ensureLocalMedia(clip.downloadUrl) ?? localPathFromUrl(clip.downloadUrl) : null;
    }
  });
  app.use(
    "/api/trpc",
    createExpressMiddleware({
      router: appRouter,
      createContext
    })
  );
  if (process.env.NODE_ENV === "development") {
    await setupVite(app, server);
  } else {
    serveStatic(app);
  }
  const preferredPort = parseInt(process.env.PORT || "3000");
  const host = process.env.HOST || void 0;
  const port = await findAvailablePort(preferredPort, host);
  if (port !== preferredPort) {
    console.log(`Port ${preferredPort} is busy, using port ${port} instead`);
  }
  server.listen(port, host, () => {
    console.log(`Server running on http://localhost:${port}/`);
    /* Database housekeeping starts once the port is open. The host gives a
     * new container only a short time to open its port, so a slow or stalled
     * database must not delay it. Starting jobs after this is safe: only rows
     * untouched for three minutes are released. */
    resetOrphanedJobs().then(({ videos: videos2, clips: clips2 }) => {
      if (videos2 > 0 || clips2 > 0) {
        console.log(`[Startup] Reset ${videos2} interrupted import(s) and ${clips2} interrupted render(s)`);
      }
    }).catch((err) => {
      console.warn("[Startup] Could not reset interrupted jobs:", err);
    });
    /* Keep checking: a job that dies later has to be released too. */
    setInterval(() => {
      resetOrphanedJobs().then(({ videos: videos2, clips: clips2 }) => {
        if (videos2 > 0 || clips2 > 0) console.log(`[Jobs] Released ${videos2} abandoned import(s) and ${clips2} abandoned render(s)`);
      }).catch(() => {});
    }, 12e4).unref();
    setInterval(() => { void sweepAnalysisCopies(); }, 30 * 6e4).unref();
  });
}
/* The 360p copies made for visual analysis (video-src…) are a cache that no
 * record points at, so nothing else deletes them. On Cloud Run the disk is
 * memory: left alone they pile up until the instance runs out and restarts.
 * Four hours covers the longest transcription (two hours) and the highlight
 * search that follows it. */
async function sweepAnalysisCopies(maxAgeMs = 4 * 60 * 60_000) {
  const names = await fs.readdir(VIDEOS_DIR).catch(() => []);
  let removed = 0;
  for (const name of names) {
    if (!/^video-src[a-f0-9]{10}-[a-f0-9]{10}\.mp4$/.test(name)) continue;
    const file = path.join(VIDEOS_DIR, name);
    const stat = await fs.stat(file).catch(() => null);
    if (stat && Date.now() - stat.mtimeMs > maxAgeMs && await fs.rm(file, { force: true }).then(() => true, () => false)) removed++;
  }
  if (removed) console.log(`[Media] Removed ${removed} old visual-analysis cop${removed === 1 ? "y" : "ies"}`);
}
export { appRouter, translateClipCaptions, buildCropFilter, normaliseSegments, renderClipFromHostedNow };

if (process.argv[1] && fs7.existsSync(process.argv[1]) && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  startServer().catch(error => {
    console.error(error);
    process.exitCode = 1;
  });
}
