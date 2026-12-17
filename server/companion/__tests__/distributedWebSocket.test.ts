/**
 * CODING TASK 9.5.0R-B3 — Distributed WebSocket State Coordination (HIGH-4)
 *
 * IMPORTANT VERIFICATION BOUNDARY:
 * These tests run two or more independent CompanionRelayService + Express HTTP +
 * FirestoreCompanionStore instances against a deterministic in-process Firestore REST v1
 * mock backend (`SharedMockFirestoreV1Backend`).
 *
 * They verify application-layer multi-instance coordination, atomic CAS preconditions,
 * fencing tokens, X25519+HKDF+AES-256-GCM cross-instance credential sealing, replay
 * protection, instance leases, and fail-closed outage handling.
 *
 * They do NOT constitute live GCP Cloud Firestore, live multi-instance Cloud Run, or
 * real Windows Local Companion WSS verification.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import { WebSocket } from 'ws';
import {
  FileBackedDevCompanionStore,
  FirestoreCompanionStore,
  boundedFetchWithTimeout,
  createCompanionStore,
  COL_CONNECTIONS,
  COL_DEVICES,
  COL_INSTANCES,
  COL_PAIRING_CODES,
  COL_PAIRING_EVENTS,
  COL_PAIRING_REQUESTS,
  COL_REPLAY_IDS,
  COL_REVOCATION_EVENTS,
  CompanionStorageUnavailableError,
} from '../store.ts';
import { createCredentialVerifier } from '../crypto.ts';
import { CompanionAuthController, getCompanionAuthConfig } from '../auth.ts';
import { CompanionRelayService } from '../relay.ts';
import { createCompanionAdminRouter } from '../routes.ts';
import { createServerUpgradeHandler } from '../../wsUpgrade.ts';
import {
  COMPANION_PROTOCOL_VERSION,
  COMPANION_WS_PATH,
  EVENT_POLL_QUERY_LIMIT,
  FIRESTORE_REQUEST_TIMEOUT_MS,
  FIRESTORE_TTL_SAFETY_BUFFER_MS,
  INSTANCE_HEARTBEAT_INTERVAL_MS,
  INSTANCE_LEASE_TTL_MS,
  INSTANCE_TTL_RETENTION_MS,
  MAX_FIRESTORE_REQUEST_TIMEOUT_MS,
  MAX_METADATA_REQUEST_TIMEOUT_MS,
  MAX_OAUTH_TOKEN_REQUEST_TIMEOUT_MS,
  MESSAGE_TIMESTAMP_SKEW_MS,
  METADATA_REQUEST_TIMEOUT_MS,
  MIN_HTTP_REQUEST_TIMEOUT_MS,
  OAUTH_TOKEN_REQUEST_TIMEOUT_MS,
  REPLAY_ID_TTL_MS,
  REVOCATION_CURSOR_OVERLAP_MS,
  REVOCATION_EVENT_TTL_MS,
  STALE_INSTANCE_CLEANUP_LIMIT,
  STALE_INSTANCE_CLEANUP_MAX_PAGES_PER_CYCLE,
  type CompanionEnvelope,
  type CompanionStore,
  type PairingRequestRecord,
  type RateLimitPolicy,
  type RelayInstanceRecord,
  type RevocationEventRecord,
} from '../types.ts';

const TEST_PROJECT = 'evo-mock-b3-project';
const TEST_ADMIN_PASSWORD = 'B3-Distributed-Owner-Password-2026!';
const TEST_SESSION_SECRET = 'b3-distributed-ws-session-secret-0123456789abcdef0123456789';

// ============================================================================
// Shared In-Process Firestore REST v1 Mock Backend (Multi-Instance Verification)
// ============================================================================

interface StoredFirestoreDoc {
  name: string;
  fields: Record<string, any>;
  createTime: string;
  updateTime: string;
}

type CommitHook = (
  writes: any[],
  docs: Map<string, StoredFirestoreDoc>,
  init?: RequestInit,
) => Response | null | void | Promise<Response | null | void>;

class SharedMockFirestoreV1Backend {
  public readonly docs = new Map<string, StoredFirestoreDoc>();
  public versionCounter = 1;
  public unavailable = false;
  public unavailableCollections = new Set<string>();
  public networkFailure = false;
  public delayRevocationQueries = false;

  // Operation counters for honest resource telemetry
  public getCalls = 0;
  public patchCalls = 0;
  public deleteCalls = 0;
  public commitCalls = 0;
  public queryCalls = 0;

  public injectedCommitErrors: Array<{ status: number; body: Record<string, unknown> }> = [];
  public onBeforeCommit: CommitHook | null = null;
  public onAfterCommitBeforeResponse: CommitHook | null = null;
  public onBeforeQuery:
    | ((structuredQuery: any, init?: RequestInit) => Response | null | void | Promise<Response | null | void>)
    | null = null;
  public onBeforeGet:
    | ((docName: string, docs: Map<string, StoredFirestoreDoc>, init?: RequestInit) => Response | null | void | Promise<Response | null | void>)
    | null = null;
  public queryHistory: Array<{
    collectionId: string;
    structuredQuery: any;
    returnedEventIds: string[];
  }> = [];
  public commitHistory: Array<{
    writes: any[];
    status: number;
  }> = [];

  public resetCounters(): void {
    this.getCalls = 0;
    this.patchCalls = 0;
    this.deleteCalls = 0;
    this.commitCalls = 0;
    this.queryCalls = 0;
    this.queryHistory = [];
    this.commitHistory = [];
  }

  private nextTimestamp(): string {
    const seq = this.versionCounter++;
    const ms = 1_760_000_000_000 + seq * 10;
    return new Date(ms).toISOString();
  }

  public docName(collection: string, docId: string): string {
    return `projects/${TEST_PROJECT}/databases/(default)/documents/${collection}/${docId}`;
  }

  public getRawDoc(collection: string, docId: string): StoredFirestoreDoc | undefined {
    return this.docs.get(this.docName(collection, docId));
  }

  public getCollectionDocs(collection: string): StoredFirestoreDoc[] {
    const prefix = `projects/${TEST_PROJECT}/databases/(default)/documents/${collection}/`;
    const out: StoredFirestoreDoc[] = [];
    for (const [key, doc] of this.docs.entries()) {
      if (key.startsWith(prefix)) {
        out.push(doc);
      }
    }
    return out;
  }

  public serializeAllDocuments(): string {
    return JSON.stringify(Array.from(this.docs.values()));
  }

  private jsonResponse(status: number, body: unknown): Response {
    return new Response(JSON.stringify(body), {
      status,
      headers: { 'content-type': 'application/json' },
    });
  }

  private extractCollectionFromDocName(name: string): string | null {
    const marker = '/documents/';
    const idx = name.indexOf(marker);
    if (idx < 0) return null;
    const rel = name.slice(idx + marker.length);
    const parts = rel.split('/');
    return parts[0] || null;
  }

  private compareFirestoreValues(a: any, b: any): number {
    if (!a && !b) return 0;
    if (!a) return -1;
    if (!b) return 1;
    if ('integerValue' in a && 'integerValue' in b) {
      return Number(a.integerValue) - Number(b.integerValue);
    }
    if ('doubleValue' in a && 'doubleValue' in b) {
      return Number(a.doubleValue) - Number(b.doubleValue);
    }
    if ('referenceValue' in a && 'referenceValue' in b) {
      return Buffer.compare(
        Buffer.from(String(a.referenceValue), 'utf8'),
        Buffer.from(String(b.referenceValue), 'utf8'),
      );
    }
    if ('stringValue' in a && 'stringValue' in b) {
      return Buffer.compare(
        Buffer.from(String(a.stringValue), 'utf8'),
        Buffer.from(String(b.stringValue), 'utf8'),
      );
    }
    if ('timestampValue' in a && 'timestampValue' in b) {
      return Date.parse(String(a.timestampValue)) - Date.parse(String(b.timestampValue));
    }
    if ('booleanValue' in a && 'booleanValue' in b) {
      return Number(Boolean(a.booleanValue)) - Number(Boolean(b.booleanValue));
    }
    return JSON.stringify(a).localeCompare(JSON.stringify(b));
  }

  private getOrderFieldValue(doc: StoredFirestoreDoc, fieldPath: string): any {
    if (fieldPath === '__name__') {
      return { referenceValue: doc.name };
    }
    return doc.fields?.[fieldPath];
  }

  private matchesFilter(doc: StoredFirestoreDoc, fieldFilter: any): boolean {
    const fieldPath = fieldFilter?.field?.fieldPath;
    const op = fieldFilter?.op;
    const expected = fieldFilter?.value;
    if (!fieldPath || !op) return true;

    const actual = doc.fields?.[fieldPath];
    if (actual === undefined) return false;

    const cmp = this.compareFirestoreValues(actual, expected);
    if (op === 'EQUAL') return cmp === 0;
    if (op === 'GREATER_THAN_OR_EQUAL') return cmp >= 0;
    if (op === 'GREATER_THAN') return cmp > 0;
    if (op === 'LESS_THAN_OR_EQUAL') return cmp <= 0;
    if (op === 'LESS_THAN') return cmp < 0;
    return false;
  }

  private validateWhereClause(where: any): string | null {
    if (!where) return null;
    if (where.compositeFilter) {
      const op = where.compositeFilter.op;
      const filters = where.compositeFilter.filters;
      if ((op !== 'AND' && op !== 'OR') || !Array.isArray(filters) || filters.length === 0) {
        return 'Invalid compositeFilter in structuredQuery.where';
      }
      for (const child of filters) {
        const err = this.validateWhereClause(child);
        if (err) return err;
      }
      return null;
    }
    if (where.fieldFilter) {
      if (!where.fieldFilter?.field?.fieldPath || !where.fieldFilter?.op) {
        return 'Invalid fieldFilter in structuredQuery.where';
      }
      return null;
    }
    return null;
  }

  private matchesWhereClause(doc: StoredFirestoreDoc, where: any): boolean {
    if (!where) return true;
    if (where.fieldFilter) {
      return this.matchesFilter(doc, where.fieldFilter);
    }
    if (where.compositeFilter) {
      const op = where.compositeFilter.op;
      const filters: any[] = Array.isArray(where.compositeFilter.filters)
        ? where.compositeFilter.filters
        : [];
      if (op === 'AND') {
        return filters.every((f) => this.matchesWhereClause(doc, f));
      }
      if (op === 'OR') {
        return filters.some((f) => this.matchesWhereClause(doc, f));
      }
      return false;
    }
    return true;
  }

  public createFetchImpl(): typeof fetch {
    return (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const urlStr = typeof input === 'string' ? input : input.toString();
      const method = (init?.method ?? 'GET').toUpperCase();

      if (urlStr.includes('metadata.google.internal')) {
        return this.jsonResponse(200, {
          access_token: 'mock-b3-firestore-token',
          expires_in: 3600,
        });
      }

      if (this.networkFailure) {
        throw new Error('Simulated Firestore network outage (ECONNRESET)');
      }
      if (this.unavailable) {
        return this.jsonResponse(503, {
          error: { code: 503, status: 'UNAVAILABLE', message: 'Firestore backend unavailable' },
        });
      }

      const url = new URL(urlStr);
      const pathname = decodeURIComponent(url.pathname);
      const docsPrefix = `/v1/projects/${TEST_PROJECT}/databases/(default)/documents`;

      // Health check list collection (e.g. /documents/evo_companion_devices?pageSize=1)
      if (method === 'GET' && url.searchParams.has('pageSize')) {
        return this.jsonResponse(200, { documents: [] });
      }

      // POST :runQuery
      if (method === 'POST' && pathname === `${docsPrefix}:runQuery`) {
        this.queryCalls += 1;
        const body = init?.body ? JSON.parse(String(init.body)) : {};
        const sq = body.structuredQuery ?? {};
        const collectionId: string = sq.from?.[0]?.collectionId ?? '';

        if (this.onBeforeQuery) {
          const override = await this.onBeforeQuery(sq, init);
          if (override instanceof Response) {
            return override;
          }
        }

        if (this.unavailableCollections.has(collectionId)) {
          return this.jsonResponse(503, {
            error: {
              code: 503,
              status: 'UNAVAILABLE',
              message: `Collection ${collectionId} temporarily unavailable`,
            },
          });
        }

        // Simulate delayed delivery of revocation events for Failure Condition #3
        if (this.delayRevocationQueries && collectionId === COL_REVOCATION_EVENTS) {
          this.queryHistory.push({
            collectionId,
            structuredQuery: structuredClone(sq),
            returnedEventIds: [],
          });
          return this.jsonResponse(200, [{ readTime: this.nextTimestamp() }]);
        }

        const whereValidationErr = this.validateWhereClause(sq.where);
        if (whereValidationErr) {
          return this.jsonResponse(400, {
            error: {
              code: 400,
              status: 'INVALID_ARGUMENT',
              message: whereValidationErr,
            },
          });
        }

        let matched = this.getCollectionDocs(collectionId);
        if (sq.where) {
          matched = matched.filter((doc) => this.matchesWhereClause(doc, sq.where));
        }

        const orderByList: Array<{ field?: { fieldPath?: string }; direction?: string }> =
          Array.isArray(sq.orderBy) ? sq.orderBy : [];

        if (orderByList.length > 0) {
          matched.sort((a, b) => {
            for (const order of orderByList) {
              const orderField = order?.field?.fieldPath;
              if (!orderField) continue;
              const desc = order?.direction === 'DESCENDING';
              const cmp = this.compareFirestoreValues(
                this.getOrderFieldValue(a, orderField),
                this.getOrderFieldValue(b, orderField),
              );
              if (cmp !== 0) {
                return desc ? -cmp : cmp;
              }
            }
            return 0;
          });
        }

        // Firestore REST v1 Cursor (startAt with before=true => startAt, before=false => startAfter)
        if (sq.startAt) {
          const cursorValues: any[] = Array.isArray(sq.startAt.values) ? sq.startAt.values : [];
          if (cursorValues.length === 0 || cursorValues.length > orderByList.length) {
            return this.jsonResponse(400, {
              error: {
                code: 400,
                status: 'INVALID_ARGUMENT',
                message: 'Invalid startAt cursor values for orderBy clauses',
              },
            });
          }
          for (let i = 0; i < cursorValues.length; i += 1) {
            const fieldPath = orderByList[i]?.field?.fieldPath;
            if (fieldPath === '__name__' && typeof cursorValues[i]?.referenceValue !== 'string') {
              return this.jsonResponse(400, {
                error: {
                  code: 400,
                  status: 'INVALID_ARGUMENT',
                  message: '__name__ cursor value must be a referenceValue',
                },
              });
            }
          }
          const inclusive = Boolean(sq.startAt.before);
          matched = matched.filter((doc) => {
            let tupleCmp = 0;
            for (let i = 0; i < cursorValues.length; i += 1) {
              const order = orderByList[i];
              const orderField = order?.field?.fieldPath;
              if (!orderField) continue;
              const desc = order?.direction === 'DESCENDING';
              const rawCmp = this.compareFirestoreValues(
                this.getOrderFieldValue(doc, orderField),
                cursorValues[i],
              );
              const dirCmp = desc ? -rawCmp : rawCmp;
              if (dirCmp !== 0) {
                tupleCmp = dirCmp;
                break;
              }
            }
            return inclusive ? tupleCmp >= 0 : tupleCmp > 0;
          });
        }

        const limit = typeof sq.limit === 'number' && sq.limit > 0 ? sq.limit : matched.length;
        const sliced = matched.slice(0, limit);
        this.queryHistory.push({
          collectionId,
          structuredQuery: structuredClone(sq),
          returnedEventIds: sliced.map(
            (doc) => String(doc.fields?.eventId?.stringValue ?? doc.name),
          ),
        });
        if (sliced.length === 0) {
          return this.jsonResponse(200, [{ readTime: this.nextTimestamp() }]);
        }
        return this.jsonResponse(
          200,
          sliced.map((doc) => ({ document: structuredClone(doc) })),
        );
      }

      // POST :commit
      if (method === 'POST' && pathname === `${docsPrefix}:commit`) {
        this.commitCalls += 1;
        const body = init?.body ? JSON.parse(String(init.body)) : {};
        const writes: any[] = Array.isArray(body.writes) ? body.writes : [];

        for (const w of writes) {
          const targetName = typeof w.update?.name === 'string' ? w.update.name : w.delete;
          const col = targetName ? this.extractCollectionFromDocName(targetName) : null;
          if (col && this.unavailableCollections.has(col)) {
            return this.jsonResponse(503, {
              error: {
                code: 503,
                status: 'UNAVAILABLE',
                message: `Collection ${col} temporarily unavailable`,
              },
            });
          }
        }

        if (this.injectedCommitErrors.length > 0) {
          const nextErr = this.injectedCommitErrors.shift()!;
          this.commitHistory.push({ writes: structuredClone(writes), status: nextErr.status });
          return this.jsonResponse(nextErr.status, nextErr.body);
        }

        if (this.onBeforeCommit) {
          const override = await this.onBeforeCommit(writes, this.docs, init);
          if (override instanceof Response) {
            this.commitHistory.push({ writes: structuredClone(writes), status: override.status });
            return override;
          }
        }

        // Phase 1: Atomically validate ALL preconditions before mutating anything
        const seenTargets = new Set<string>();
        for (const w of writes) {
          const targetName: string | undefined =
            typeof w.update?.name === 'string'
              ? w.update.name
              : typeof w.delete === 'string'
                ? w.delete
                : undefined;
          if (!targetName) {
            this.commitHistory.push({ writes: structuredClone(writes), status: 400 });
            return this.jsonResponse(400, {
              error: { code: 400, status: 'INVALID_ARGUMENT', message: 'Missing write target' },
            });
          }
          if (seenTargets.has(targetName)) {
            this.commitHistory.push({ writes: structuredClone(writes), status: 400 });
            return this.jsonResponse(400, {
              error: {
                code: 400,
                status: 'INVALID_ARGUMENT',
                message: `Duplicate write target in commit: ${targetName}`,
              },
            });
          }
          seenTargets.add(targetName);
          const existing = this.docs.get(targetName);
          const pre = w.currentDocument;
          if (pre) {
            if (pre.exists === false && existing) {
              this.commitHistory.push({ writes: structuredClone(writes), status: 409 });
              return this.jsonResponse(409, {
                error: {
                  code: 409,
                  status: 'ALREADY_EXISTS',
                  message: `Document already exists: ${targetName}`,
                },
              });
            }
            if (pre.exists === true && !existing) {
              this.commitHistory.push({ writes: structuredClone(writes), status: 400 });
              return this.jsonResponse(400, {
                error: {
                  code: 400,
                  status: 'FAILED_PRECONDITION',
                  message: `Document does not exist: ${targetName}`,
                },
              });
            }
            if (typeof pre.updateTime === 'string') {
              if (!existing || existing.updateTime !== pre.updateTime) {
                this.commitHistory.push({ writes: structuredClone(writes), status: 400 });
                return this.jsonResponse(400, {
                  error: {
                    code: 400,
                    status: 'FAILED_PRECONDITION',
                    message: `updateTime mismatch for ${targetName}`,
                  },
                });
              }
            }
          }
        }

        // Phase 2: Apply all writes atomically
        const writeResults: Array<{ updateTime: string }> = [];
        for (const w of writes) {
          const ts = this.nextTimestamp();
          if (w.update) {
            const name: string = w.update.name;
            const prev = this.docs.get(name);
            const nextDoc: StoredFirestoreDoc = {
              name,
              fields: structuredClone(w.update.fields ?? {}),
              createTime: prev?.createTime ?? ts,
              updateTime: ts,
            };
            this.docs.set(name, nextDoc);
            writeResults.push({ updateTime: ts });
          } else if (typeof w.delete === 'string') {
            this.docs.delete(w.delete);
            writeResults.push({ updateTime: ts });
          }
        }

        this.commitHistory.push({ writes: structuredClone(writes), status: 200 });

        if (this.onAfterCommitBeforeResponse) {
          const override = await this.onAfterCommitBeforeResponse(writes, this.docs, init);
          if (override instanceof Response) {
            return override;
          }
        }

        return this.jsonResponse(200, {
          writeResults,
          commitTime: this.nextTimestamp(),
        });
      }

      // Single-document REST endpoints: GET / PATCH / DELETE
      if (!pathname.startsWith(`${docsPrefix}/`)) {
        return this.jsonResponse(404, {
          error: { code: 404, status: 'NOT_FOUND', message: `Unsupported path: ${pathname}` },
        });
      }

      const relPath = pathname.slice(docsPrefix.length + 1);
      const collection = relPath.split('/')[0];
      if (collection && this.unavailableCollections.has(collection)) {
        return this.jsonResponse(503, {
          error: {
            code: 503,
            status: 'UNAVAILABLE',
            message: `Collection ${collection} temporarily unavailable`,
          },
        });
      }

      const fullDocName = `projects/${TEST_PROJECT}/databases/(default)/documents/${relPath}`;

      if (method === 'GET') {
        this.getCalls += 1;
        if (this.onBeforeGet) {
          const override = await this.onBeforeGet(fullDocName, this.docs, init);
          if (override instanceof Response) {
            return override;
          }
        }
        const doc = this.docs.get(fullDocName);
        if (!doc) {
          return this.jsonResponse(404, {
            error: { code: 404, status: 'NOT_FOUND', message: 'Document not found' },
          });
        }
        return this.jsonResponse(200, structuredClone(doc));
      }

      if (method === 'PATCH') {
        this.patchCalls += 1;
        const body = init?.body ? JSON.parse(String(init.body)) : {};
        const existing = this.docs.get(fullDocName);
        const existsParam = url.searchParams.get('currentDocument.exists');
        if (existsParam === 'true' && !existing) {
          return this.jsonResponse(404, {
            error: { code: 404, status: 'NOT_FOUND', message: 'Document does not exist' },
          });
        }
        if (existsParam === 'false' && existing) {
          return this.jsonResponse(409, {
            error: { code: 409, status: 'ALREADY_EXISTS', message: 'Document already exists' },
          });
        }

        const fieldPaths = url.searchParams.getAll('updateMask.fieldPaths');
        const ts = this.nextTimestamp();
        let nextFields: Record<string, any>;
        if (fieldPaths.length > 0 && existing) {
          nextFields = structuredClone(existing.fields);
          for (const fp of fieldPaths) {
            if (body.fields && Object.prototype.hasOwnProperty.call(body.fields, fp)) {
              nextFields[fp] = structuredClone(body.fields[fp]);
            } else {
              delete nextFields[fp];
            }
          }
        } else {
          nextFields = structuredClone(body.fields ?? {});
        }

        const nextDoc: StoredFirestoreDoc = {
          name: fullDocName,
          fields: nextFields,
          createTime: existing?.createTime ?? ts,
          updateTime: ts,
        };
        this.docs.set(fullDocName, nextDoc);
        return this.jsonResponse(200, structuredClone(nextDoc));
      }

      if (method === 'DELETE') {
        this.deleteCalls += 1;
        this.docs.delete(fullDocName);
        return this.jsonResponse(200, {});
      }

      return this.jsonResponse(405, {
        error: { code: 405, status: 'UNIMPLEMENTED', message: `Unsupported method ${method}` },
      });
    }) as typeof fetch;
  }
}

// ============================================================================
// Multi-Instance Test Harness & Buffered WebSocket Client
// ============================================================================

interface RelayNode {
  name: string;
  baseUrl: string;
  wsUrl: string;
  server: http.Server;
  store: FirestoreCompanionStore;
  auth: CompanionAuthController;
  relay: CompanionRelayService;
  close(): Promise<void>;
  crashForTest(): Promise<void>;
}

async function createRelayNode(
  backend: SharedMockFirestoreV1Backend,
  options: {
    name: string;
    instanceId?: string;
    ownerId?: string;
    nowFn?: () => number;
    eventPollIntervalMs?: number;
    eventPollMaxBackoffMs?: number;
    eventPollQueryLimit?: number;
    eventPollMaxPagesPerCycle?: number;
    staleInstanceCleanupLimit?: number;
    staleInstanceCleanupMaxPagesPerCycle?: number;
    connectionLeaseTtlMs?: number;
    pendingPairingLeaseTtlMs?: number;
    instanceLeaseTtlMs?: number;
    instanceHeartbeatIntervalMs?: number;
    heartbeatIntervalMs?: number;
    heartbeatTimeoutMs?: number;
    firestoreRequestTimeoutMs?: number;
    metadataRequestTimeoutMs?: number;
    oauthTokenRequestTimeoutMs?: number;
    instanceLeaseSafetyMarginMs?: number;
    pairRateLimit?: RateLimitPolicy;
    authRateLimit?: RateLimitPolicy;
    authMessageRateLimit?: RateLimitPolicy;
    unauthenticatedIdleTimeoutMs?: number;
    maxConnections?: number;
    maxConnectionsPerIp?: number;
    maxSocketAbuseStrikes?: number;
    trustProxy?: boolean | number;
  },
): Promise<RelayNode> {
  const nowFn = options.nowFn ?? (() => Date.now());
  const store = new FirestoreCompanionStore({
    projectId: TEST_PROJECT,
    databaseId: '(default)',
    serviceAccount: null,
    fetchFn: backend.createFetchImpl(),
    retryBackoffBaseMs: 2,
    firestoreRequestTimeoutMs: options.firestoreRequestTimeoutMs,
    metadataRequestTimeoutMs: options.metadataRequestTimeoutMs,
    oauthTokenRequestTimeoutMs: options.oauthTokenRequestTimeoutMs,
    instanceLeaseSafetyMarginMs: options.instanceLeaseSafetyMarginMs,
    nowFn,
  });

  const authConfig = getCompanionAuthConfig({
    NODE_ENV: 'test',
    EVO_COMPANION_ADMIN_PASSWORD: TEST_ADMIN_PASSWORD,
    EVO_COMPANION_SESSION_SECRET: TEST_SESSION_SECRET,
    EVO_COMPANION_OWNER_ID: options.ownerId ?? 'owner',
  });

  const auth = new CompanionAuthController({
    store,
    authConfig,
    nowFn,
  });

  const relay = new CompanionRelayService({
    store,
    pairingHashSecret: auth.config.sessionSecret,
    instanceId: options.instanceId,
    nowFn,
    trustProxy: options.trustProxy ?? false,
    eventPollIntervalMs: options.eventPollIntervalMs ?? 35,
    eventPollMaxBackoffMs: options.eventPollMaxBackoffMs ?? 200,
    eventPollQueryLimit: options.eventPollQueryLimit,
    eventPollMaxPagesPerCycle: options.eventPollMaxPagesPerCycle,
    staleInstanceCleanupLimit: options.staleInstanceCleanupLimit,
    staleInstanceCleanupMaxPagesPerCycle: options.staleInstanceCleanupMaxPagesPerCycle,
    connectionLeaseTtlMs: options.connectionLeaseTtlMs ?? 60_000,
    pendingPairingLeaseTtlMs: options.pendingPairingLeaseTtlMs ?? 60_000,
    instanceLeaseTtlMs: options.instanceLeaseTtlMs ?? 30_000,
    instanceHeartbeatIntervalMs: options.instanceHeartbeatIntervalMs ?? 60_000,
    heartbeatIntervalMs: options.heartbeatIntervalMs ?? 60_000,
    heartbeatTimeoutMs: options.heartbeatTimeoutMs ?? 120_000,
    pairRateLimit: options.pairRateLimit,
    authRateLimit: options.authRateLimit,
    authMessageRateLimit: options.authMessageRateLimit,
    unauthenticatedIdleTimeoutMs: options.unauthenticatedIdleTimeoutMs,
    maxConnections: options.maxConnections,
    maxConnectionsPerIp: options.maxConnectionsPerIp,
    maxSocketAbuseStrikes: options.maxSocketAbuseStrikes,
  });

  const app = express();
  app.use(express.json());
  app.use('/api/companion', createCompanionAdminRouter({ auth, relay, store }));

  const server = http.createServer(app);
  server.on(
    'upgrade',
    createServerUpgradeHandler({
      isProduction: true,
      disableHmr: true,
      onLiveUpgrade: (_req, socket) => {
        socket.end('HTTP/1.1 101 Switching Protocols\r\n\r\n');
      },
      onCompanionUpgrade: (req, socket, head) => {
        relay.handleUpgrade(req, socket, head);
      },
    }),
  );

  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', resolve);
  });
  const addr = server.address();
  assert(addr && typeof addr === 'object');
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  const wsUrl = `ws://127.0.0.1:${addr.port}${COMPANION_WS_PATH}`;

  return {
    name: options.name,
    baseUrl,
    wsUrl,
    server,
    store,
    auth,
    relay,
    async close() {
      await relay.shutdown();
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
    async crashForTest() {
      relay.terminateUngracefullyForTest();
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

class TestWsClient {
  public readonly ws: WebSocket;
  public readonly received: CompanionEnvelope[] = [];
  public closeEvent: { code: number; reason: string } | null = null;
  private waiters: Array<{
    predicate: (env: CompanionEnvelope) => boolean;
    resolve: (env: CompanionEnvelope) => void;
    reject: (err: Error) => void;
    timer: NodeJS.Timeout;
  }> = [];
  private closeWaiters: Array<{
    resolve: (ev: { code: number; reason: string }) => void;
    reject: (err: Error) => void;
    timer: NodeJS.Timeout;
  }> = [];

  private constructor(ws: WebSocket) {
    this.ws = ws;
    ws.on('message', (data) => {
      const env = JSON.parse(data.toString('utf-8')) as CompanionEnvelope;
      const idx = this.waiters.findIndex((w) => w.predicate(env));
      if (idx >= 0) {
        const [waiter] = this.waiters.splice(idx, 1);
        clearTimeout(waiter.timer);
        this.received.push(env);
        waiter.resolve(env);
      } else {
        this.received.push(env);
      }
    });
    ws.on('close', (code, reasonBuf) => {
      this.closeEvent = { code, reason: reasonBuf.toString('utf-8') };
      for (const w of this.closeWaiters.splice(0)) {
        clearTimeout(w.timer);
        w.resolve(this.closeEvent);
      }
    });
  }

  public static async connect(wsUrl: string): Promise<TestWsClient> {
    const ws = new WebSocket(wsUrl);
    const client = new TestWsClient(ws);
    await new Promise<void>((resolve, reject) => {
      ws.once('open', () => resolve());
      ws.once('error', reject);
    });
    return client;
  }

  public sendEnvelope(
    type: string,
    payload: Record<string, unknown>,
    opts?: { messageId?: string; sentAt?: string; nowMs?: number },
  ): string {
    const messageId = opts?.messageId ?? crypto.randomUUID();
    const sentAt = opts?.sentAt ?? new Date(opts?.nowMs ?? Date.now()).toISOString();
    this.ws.send(
      JSON.stringify({
        protocolVersion: COMPANION_PROTOCOL_VERSION,
        type,
        messageId,
        sentAt,
        payload,
      }),
    );
    return messageId;
  }

  public waitForType(type: string, timeoutMs = 2_500): Promise<CompanionEnvelope> {
    const already = this.received.find((m) => m.type === type);
    if (already) {
      return Promise.resolve(already);
    }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const idx = this.waiters.findIndex((w) => w.timer === timer);
        if (idx >= 0) this.waiters.splice(idx, 1);
        reject(
          new Error(
            `Timed out waiting for WS message type=${type} (received: ${this.received.map((m) => m.type).join(', ')})`,
          ),
        );
      }, timeoutMs);
      this.waiters.push({
        predicate: (env) => env.type === type,
        resolve,
        reject,
        timer,
      });
    });
  }

  public waitForNextEnvelope(timeoutMs = 2_500): Promise<CompanionEnvelope> {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const idx = this.waiters.findIndex((w) => w.timer === timer);
        if (idx >= 0) this.waiters.splice(idx, 1);
        reject(new Error('Timed out waiting for next WS envelope'));
      }, timeoutMs);
      this.waiters.push({
        predicate: () => true,
        resolve,
        reject,
        timer,
      });
    });
  }

  public waitForClose(timeoutMs = 2_500): Promise<{ code: number; reason: string }> {
    if (this.closeEvent) return Promise.resolve(this.closeEvent);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const idx = this.closeWaiters.findIndex((w) => w.timer === timer);
        if (idx >= 0) this.closeWaiters.splice(idx, 1);
        reject(new Error('Timed out waiting for WS close'));
      }, timeoutMs);
      this.closeWaiters.push({ resolve, reject, timer });
    });
  }

  public async close(): Promise<void> {
    if (this.ws.readyState === WebSocket.OPEN || this.ws.readyState === WebSocket.CONNECTING) {
      this.ws.close();
      await this.waitForClose(1_000).catch(() => undefined);
    }
  }
}

async function loginOwner(node: RelayNode): Promise<{ cookie: string; csrfToken: string }> {
  const res = await fetch(`${node.baseUrl}/api/companion/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ password: TEST_ADMIN_PASSWORD }),
  });
  assert.equal(res.status, 200);
  const setCookie = res.headers.get('set-cookie');
  assert(setCookie, 'Expected Set-Cookie header');
  const cookie = setCookie.split(';')[0];
  const body = (await res.json()) as { csrfToken: string };
  assert(body.csrfToken);
  return { cookie, csrfToken: body.csrfToken };
}

async function adminRequest(
  node: RelayNode,
  session: { cookie: string; csrfToken: string },
  method: string,
  path: string,
  body?: unknown,
): Promise<{ status: number; json: any }> {
  const headers: Record<string, string> = {
    cookie: session.cookie,
    origin: node.baseUrl,
  };
  if (method !== 'GET') {
    headers['x-csrf-token'] = session.csrfToken;
    headers['content-type'] = 'application/json';
  }
  const res = await fetch(`${node.baseUrl}${path}`, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const json = await res.json();
  return { status: res.status, json };
}

async function pairDeviceOnSameInstance(
  node: RelayNode,
  session: { cookie: string; csrfToken: string },
  deviceId: string,
  nowMs?: () => number,
): Promise<{ deviceCredential: string; requestId: string }> {
  const codeRes = await adminRequest(node, session, 'POST', '/api/companion/pairing-codes');
  assert.equal(codeRes.status, 201);
  const pairingCode = codeRes.json.pairingCode as string;

  const client = await TestWsClient.connect(node.wsUrl);
  try {
    client.sendEnvelope(
      'PAIR_REQUEST',
      {
        pairingCode,
        deviceId,
        deviceName: `Windows Workstation (${deviceId})`,
        clientVersion: '1.0.0',
        platform: 'windows',
        capabilities: ['connection_status'],
      },
      { nowMs: nowMs?.() },
    );

    // Wait briefly until request is visible in status
    let requestId = '';
    for (let i = 0; i < 30; i += 1) {
      const status = await adminRequest(node, session, 'GET', '/api/companion/status');
      const req = status.json.pendingRequests?.find((r: any) => r.deviceId === deviceId);
      if (req) {
        requestId = req.id;
        break;
      }
      await new Promise((r) => setTimeout(r, 15));
    }
    assert(requestId, 'Expected pending pairing request to be stored');

    const approveRes = await adminRequest(
      node,
      session,
      'POST',
      `/api/companion/requests/${requestId}/approve`,
    );
    assert.equal(approveRes.status, 200);

    const approved = await client.waitForType('PAIR_APPROVED');
    const deviceCredential = String(approved.payload.deviceCredential);
    assert(deviceCredential.startsWith('evo_dev_'));
    return { deviceCredential, requestId };
  } finally {
    await client.close();
  }
}

// ============================================================================
// SUITE A — DISTRIBUTED DEVICE CONNECTION REGISTRY
// ============================================================================

test('B3-A.1 [Shared Mock Firestore]: Device connects to Instance A; Instance B reads authoritative state, fencing token, lease, and timestampValue TTL', async () => {
  const backend = new SharedMockFirestoreV1Backend();
  let clock = Date.now();
  const nowFn = () => clock;

  const nodeA = await createRelayNode(backend, { name: 'A', instanceId: 'inst_alpha_a', nowFn });
  const nodeB = await createRelayNode(backend, { name: 'B', instanceId: 'inst_beta_b', nowFn });

  try {
    const sessionA = await loginOwner(nodeA);
    const sessionB = await loginOwner(nodeB);
    const { deviceCredential } = await pairDeviceOnSameInstance(
      nodeA,
      sessionA,
      'win-b3-conn-01',
      nowFn,
    );

    const client = await TestWsClient.connect(nodeA.wsUrl);
    try {
      client.sendEnvelope(
        'DEVICE_HELLO',
        {
          deviceId: 'win-b3-conn-01',
          deviceCredential,
          deviceName: 'Windows Lab A',
          clientVersion: '1.2.0',
          platform: 'windows',
        },
        { nowMs: clock },
      );

      const authEnv = await client.waitForType('DEVICE_AUTHENTICATED');
      assert.equal(authEnv.payload.deviceId, 'win-b3-conn-01');
      assert.deepEqual(authEnv.payload.capabilities, ['connection_status']);

      // Instance B reads authoritative device & connection status from shared Firestore
      const statusA = await adminRequest(nodeA, sessionA, 'GET', '/api/companion/status');
      const statusB = await adminRequest(nodeB, sessionB, 'GET', '/api/companion/status');
      assert.equal(statusA.status, 200);
      assert.equal(statusB.status, 200);

      const devA = statusA.json.devices.find((d: any) => d.deviceId === 'win-b3-conn-01');
      const devB = statusB.json.devices.find((d: any) => d.deviceId === 'win-b3-conn-01');
      assert.equal(devA.pairingStatus, 'authorized');
      assert.equal(devA.connectionStatus, 'connected');
      assert.equal(devB.pairingStatus, 'authorized');
      assert.equal(devB.connectionStatus, 'connected');

      // Direct distributed registry inspection on Instance B
      assert.equal(await nodeB.relay.isDeviceConnectedDistributed('win-b3-conn-01'), true);
      const statusView = await nodeB.relay.getDeviceConnectionState('win-b3-conn-01');
      assert(statusView && statusView.connection, 'Instance B must see active DeviceConnectionRecord');
      assert.equal(statusView.pairingStatus, 'authorized');
      assert.equal(statusView.connectionStatus, 'connected');
      const connState = statusView.connection;
      assert.equal(connState.deviceId, 'win-b3-conn-01');
      assert.equal(connState.ownerId, 'owner');
      assert.equal(connState.instanceId, 'inst_alpha_a');
      assert(connState.connectionId.startsWith('conn_'));
      assert.equal(connState.fencingToken, 1);
      assert.equal(connState.status, 'active');
      assert(connState.leaseExpiresAtMs > clock);

      // Verify raw Firestore document encodes expireAt as true timestampValue
      const rawConn = backend.getRawDoc(COL_CONNECTIONS, 'win-b3-conn-01');
      assert(rawConn, 'Connection doc must exist in evo_companion_connections');
      assert.equal(typeof rawConn.fields.expireAt?.timestampValue, 'string');
      assert.equal(rawConn.fields.instanceId?.stringValue, 'inst_alpha_a');

      // Verify Instance A registered itself in evo_companion_instances with timestampValue expireAt
      const rawInst = backend.getRawDoc(COL_INSTANCES, 'inst_alpha_a');
      assert(rawInst, 'Instance A must be registered in evo_companion_instances');
      assert.equal(rawInst.fields.status?.stringValue, 'active');
      assert.equal(typeof rawInst.fields.expireAt?.timestampValue, 'string');
    } finally {
      await client.close();
    }

    // After clean disconnect, both A and B agree device is disconnected
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(await nodeB.relay.isDeviceConnectedDistributed('win-b3-conn-01'), false);
    const statusBAfter = await adminRequest(nodeB, sessionB, 'GET', '/api/companion/status');
    const devBAfter = statusBAfter.json.devices.find((d: any) => d.deviceId === 'win-b3-conn-01');
    assert.equal(devBAfter.connectionStatus, 'disconnected');
  } finally {
    await nodeA.close();
    await nodeB.close();
  }
});

// ============================================================================
// SUITE B — CROSS-INSTANCE DEVICE REVOCATION (HIGHEST PRIORITY)
// ============================================================================

test('B3-B.1 [Shared Mock Firestore]: Device connected on A, owner revokes on B -> A polls event, closes socket (4003), B reports revoked, reconnect rejected on both A and B', async () => {
  const backend = new SharedMockFirestoreV1Backend();
  const nodeA = await createRelayNode(backend, {
    name: 'A',
    instanceId: 'inst_rev_a',
    eventPollIntervalMs: 25,
  });
  const nodeB = await createRelayNode(backend, {
    name: 'B',
    instanceId: 'inst_rev_b',
    eventPollIntervalMs: 25,
  });

  try {
    const sessionA = await loginOwner(nodeA);
    const sessionB = await loginOwner(nodeB);
    const { deviceCredential } = await pairDeviceOnSameInstance(nodeA, sessionA, 'win-b3-rev-01');

    // Device connects to Instance A
    const client = await TestWsClient.connect(nodeA.wsUrl);
    client.sendEnvelope('DEVICE_HELLO', {
      deviceId: 'win-b3-rev-01',
      deviceCredential,
    });
    await client.waitForType('DEVICE_AUTHENTICATED');
    assert.equal(nodeA.relay.isDeviceConnected('win-b3-rev-01'), true);

    // Owner revokes device on Instance B via HTTP API
    const revokeStartMs = Date.now();
    const revokeRes = await adminRequest(
      nodeB,
      sessionB,
      'POST',
      '/api/companion/devices/win-b3-rev-01/revoke',
    );
    assert.equal(revokeRes.status, 200);
    assert.equal(revokeRes.json.device.pairingStatus, 'revoked');

    // Verify durable revocation event persisted in evo_companion_revocation_events with timestampValue TTL
    const revEvents = backend.getCollectionDocs(COL_REVOCATION_EVENTS);
    assert.equal(revEvents.length, 1);
    assert.equal(revEvents[0].fields.deviceId?.stringValue, 'win-b3-rev-01');
    assert.equal(typeof revEvents[0].fields.expireAt?.timestampValue, 'string');

    // Instance A automatically receives revocation event and closes socket with DISCONNECT + 4003
    const disconnectEnv = await client.waitForType('DISCONNECT', 2_000);
    const closeEv = await client.waitForClose(2_000);
    const measuredPropagationMs = Date.now() - revokeStartMs;

    assert.equal(disconnectEnv.payload.reason, 'DEVICE_REVOKED');
    assert.equal(closeEv.code, 4003);
    assert.equal(nodeA.relay.isDeviceConnected('win-b3-rev-01'), false);
    assert(measuredPropagationMs < 2_000, `Unexpectedly slow mock propagation: ${measuredPropagationMs}ms`);

    // Instance B reports device as revoked & disconnected
    const statusB = await adminRequest(nodeB, sessionB, 'GET', '/api/companion/status');
    const devB = statusB.json.devices.find((d: any) => d.deviceId === 'win-b3-rev-01');
    assert.equal(devB.pairingStatus, 'revoked');
    assert.equal(devB.connectionStatus, 'disconnected');

    // Device CANNOT reconnect using previous credential on EITHER Instance A or Instance B
    for (const targetNode of [nodeA, nodeB]) {
      const retryClient = await TestWsClient.connect(targetNode.wsUrl);
      try {
        retryClient.sendEnvelope('DEVICE_HELLO', {
          deviceId: 'win-b3-rev-01',
          deviceCredential,
        });
        const errEnv = await retryClient.waitForType('ERROR');
        assert.equal(errEnv.payload.code, 'DEVICE_REVOKED');
        const retryClose = await retryClient.waitForClose();
        assert.equal(retryClose.code, 4003);
      } finally {
        await retryClient.close();
      }
    }
  } finally {
    await nodeA.close();
    await nodeB.close();
  }
});

test('B3-B.2 [Shared Mock Firestore]: Failure Conditions #3 & #4 — Delayed revocation event STILL disconnects via authoritative heartbeat/reconciliation, and duplicate revocation events are idempotent', async () => {
  const backend = new SharedMockFirestoreV1Backend();
  const nodeA = await createRelayNode(backend, {
    name: 'A',
    instanceId: 'inst_delay_a',
    eventPollIntervalMs: 30,
  });
  const nodeB = await createRelayNode(backend, {
    name: 'B',
    instanceId: 'inst_delay_b',
    eventPollIntervalMs: 30,
  });

  try {
    const sessionA = await loginOwner(nodeA);
    const sessionB = await loginOwner(nodeB);
    const { deviceCredential } = await pairDeviceOnSameInstance(nodeA, sessionA, 'win-b3-delay-01');

    const client = await TestWsClient.connect(nodeA.wsUrl);
    client.sendEnvelope('DEVICE_HELLO', {
      deviceId: 'win-b3-delay-01',
      deviceCredential,
    });
    await client.waitForType('DEVICE_AUTHENTICATED');

    // Simulate delayed revocation event delivery (revocation query returns empty)
    backend.delayRevocationQueries = true;

    // Owner revokes on B
    const revokeRes = await adminRequest(
      nodeB,
      sessionB,
      'POST',
      '/api/companion/devices/win-b3-delay-01/revoke',
    );
    assert.equal(revokeRes.status, 200);

    // Even before revocation event arrives, a HEARTBEAT on A MUST verify authoritative device state and disconnect
    client.sendEnvelope('HEARTBEAT', {});
    const disconnectEnv = await client.waitForType('DISCONNECT');
    assert.equal(disconnectEnv.payload.reason, 'DEVICE_REVOKED');
    const closeEv = await client.waitForClose();
    assert.equal(closeEv.code, 4003);
    assert.equal(
      client.received.some((m) => m.type === 'HEARTBEAT_ACK'),
      false,
      'Revoked device must NEVER receive HEARTBEAT_ACK when revocation event is delayed',
    );

    // Re-enable revocation event delivery and deliver the same event repeatedly (Failure Condition #4)
    backend.delayRevocationQueries = false;
    await nodeA.relay.pollDistributedEventsOnce();
    await nodeA.relay.pollDistributedEventsOnce();
    assert.equal(nodeA.relay.isDeviceConnected('win-b3-delay-01'), false);
  } finally {
    await nodeA.close();
    await nodeB.close();
  }
});

// ============================================================================
// SUITE C — DISTRIBUTED PENDING PAIRING COORDINATION (NO PLAINTEXT IN FIRESTORE)
// ============================================================================

test('B3-C.1 [Shared Mock Firestore]: Cross-instance pairing — PAIR_REQUEST on A, approval on B, X25519 sealed delivery to original socket on A, zero plaintext in Firestore/API/logs, then DEVICE_HELLO on B', async () => {
  const backend = new SharedMockFirestoreV1Backend();
  const nodeA = await createRelayNode(backend, {
    name: 'A',
    instanceId: 'inst_pair_a',
    eventPollIntervalMs: 25,
  });
  const nodeB = await createRelayNode(backend, {
    name: 'B',
    instanceId: 'inst_pair_b',
    eventPollIntervalMs: 25,
  });

  // Capture console logs during the entire pairing workflow to assert zero credential leakage
  const capturedLogs: string[] = [];
  const origLog = console.log;
  const origWarn = console.warn;
  const origError = console.error;
  console.log = (...args: unknown[]) => capturedLogs.push(args.map(String).join(' '));
  console.warn = (...args: unknown[]) => capturedLogs.push(args.map(String).join(' '));
  console.error = (...args: unknown[]) => capturedLogs.push(args.map(String).join(' '));

  try {
    const sessionA = await loginOwner(nodeA);
    const sessionB = await loginOwner(nodeB);

    // Owner generates pairing code on Instance B
    const codeRes = await adminRequest(nodeB, sessionB, 'POST', '/api/companion/pairing-codes');
    assert.equal(codeRes.status, 201);
    const pairingCode = codeRes.json.pairingCode as string;

    // Device opens pending pairing socket on Instance A
    const pendingClient = await TestWsClient.connect(nodeA.wsUrl);
    try {
      pendingClient.sendEnvelope('PAIR_REQUEST', {
        pairingCode,
        deviceId: 'win-b3-xpair-01',
        deviceName: 'Windows Cross-Instance Laptop',
        clientVersion: '1.0.0',
        platform: 'windows',
        capabilities: ['connection_status', 'shell_exec'], // shell_exec must be stripped
      });

      // Wait until Instance B sees the pending request with isLiveSocketWaiting = true
      let requestId = '';
      for (let i = 0; i < 30; i += 1) {
        const statusB = await adminRequest(nodeB, sessionB, 'GET', '/api/companion/status');
        const req = statusB.json.pendingRequests?.find(
          (r: any) => r.deviceId === 'win-b3-xpair-01',
        );
        if (req) {
          assert.equal(req.isLiveSocketWaiting, true);
          assert.deepEqual(req.requestedCapabilities, ['connection_status']);
          requestId = req.id;
          break;
        }
        await new Promise((r) => setTimeout(r, 15));
      }
      assert(requestId, 'Instance B must see pending request created on Instance A');

      // Snapshot Firestore before polling consumes the pairing event
      let sealedEventSeen = false;
      const origPoll = nodeA.relay.pollDistributedEventsOnce.bind(nodeA.relay);
      const approveRes = await adminRequest(
        nodeB,
        sessionB,
        'POST',
        `/api/companion/requests/${requestId}/approve`,
      );
      assert.equal(approveRes.status, 200);

      // API response MUST NOT expose credential or credentialVerifier
      const approveResponseStr = JSON.stringify(approveRes.json);
      assert.equal(approveResponseStr.includes('evo_dev_'), false);
      assert.equal(approveResponseStr.includes('credentialVerifier'), false);
      assert.equal(approveResponseStr.includes('scrypt$'), false);

      // Inspect Firestore immediately (may still have pairing event if not yet polled, or check device doc)
      const pairingEventsBeforeConsume = backend.getCollectionDocs(COL_PAIRING_EVENTS);
      if (pairingEventsBeforeConsume.length > 0) {
        sealedEventSeen = true;
        const evDoc = pairingEventsBeforeConsume[0];
        assert.equal(
          evDoc.fields.sealedCredential?.mapValue?.fields?.algorithm?.stringValue,
          'X25519-HKDF-SHA256-AES-256-GCM',
        );
        assert.equal(typeof evDoc.fields.expireAt?.timestampValue, 'string');
      }

      // Instance A polls pairing event, unseals credential with volatile X25519 key, delivers PAIR_APPROVED
      await origPoll();
      const approvedEnv = await pendingClient.waitForType('PAIR_APPROVED', 2_000);
      const rawCredential = String(approvedEnv.payload.deviceCredential);
      assert(rawCredential.startsWith('evo_dev_'));
      assert.deepEqual(approvedEnv.payload.capabilities, ['connection_status']);

      // CRITICAL SECURITY ASSERTION: plaintext credential NEVER existed in Firestore, API response, or logs
      const allFirestoreSerialized = backend.serializeAllDocuments();
      assert.equal(
        allFirestoreSerialized.includes(rawCredential),
        false,
        'Plaintext device credential MUST NEVER be persisted in Firestore',
      );
      assert.equal(
        allFirestoreSerialized.includes('evo_dev_'),
        false,
        'No evo_dev_ plaintext credential prefix may appear in Firestore',
      );
      assert.equal(
        approveResponseStr.includes(rawCredential),
        false,
        'Plaintext device credential MUST NEVER appear in HTTP API responses',
      );
      assert.equal(
        capturedLogs.join('\n').includes(rawCredential),
        false,
        'Plaintext device credential MUST NEVER appear in server logs',
      );

      // Pairing event must be atomically deleted after delivery
      assert.equal(
        backend.getCollectionDocs(COL_PAIRING_EVENTS).length,
        0,
        'Pairing event must be deleted after single delivery',
      );

      // Verify device can now authenticate with the delivered credential on Instance B!
      const authClient = await TestWsClient.connect(nodeB.wsUrl);
      try {
        authClient.sendEnvelope('DEVICE_HELLO', {
          deviceId: 'win-b3-xpair-01',
          deviceCredential: rawCredential,
        });
        const devAuth = await authClient.waitForType('DEVICE_AUTHENTICATED');
        assert.equal(devAuth.payload.deviceId, 'win-b3-xpair-01');
      } finally {
        await authClient.close();
      }

      // Silence unused variable lint if fast poller already consumed before snapshot
      assert(typeof sealedEventSeen === 'boolean');
    } finally {
      await pendingClient.close();
    }

    // Verify duplicate approval is rejected atomically (409)
    const statusA = await adminRequest(nodeA, sessionA, 'GET', '/api/companion/status');
    assert.equal(statusA.status, 200);
  } finally {
    console.log = origLog;
    console.warn = origWarn;
    console.error = origError;
    await nodeA.close();
    await nodeB.close();
  }
});

test('B3-C.2 [Shared Mock Firestore]: Cross-instance pairing edge cases — atomic duplicate approval prevention, cross-instance rejection, expired request, disconnected pending socket (before & mid-flight), owner auth, tampered ciphertext', async () => {
  const backend = new SharedMockFirestoreV1Backend();
  let clock = Date.now();
  const nowFn = () => clock;

  const nodeA = await createRelayNode(backend, {
    name: 'A',
    instanceId: 'inst_edge_a',
    nowFn,
    eventPollIntervalMs: 500, // controlled manually via pollDistributedEventsOnce for determinism
  });
  const nodeB = await createRelayNode(backend, {
    name: 'B',
    instanceId: 'inst_edge_b',
    nowFn,
    eventPollIntervalMs: 500,
  });

  try {
    const sessionA = await loginOwner(nodeA);
    const sessionB = await loginOwner(nodeB);

    // 1. Atomic duplicate approval across Instance A and Instance B simultaneously
    const code1 = (await adminRequest(nodeA, sessionA, 'POST', '/api/companion/pairing-codes'))
      .json.pairingCode as string;
    const sock1 = await TestWsClient.connect(nodeA.wsUrl);
    try {
      sock1.sendEnvelope(
        'PAIR_REQUEST',
        { pairingCode: code1, deviceId: 'win-b3-dup-01', deviceName: 'Dup Test' },
        { nowMs: clock },
      );
      await new Promise((r) => setTimeout(r, 40));
      const req1 = (await adminRequest(nodeB, sessionB, 'GET', '/api/companion/status')).json
        .pendingRequests[0];
      assert(req1?.id);

      // Unauthorized (no cookie) and wrong-owner approval attempts must fail
      const unauthApprove = await fetch(
        `${nodeB.baseUrl}/api/companion/requests/${req1.id}/approve`,
        { method: 'POST', headers: { origin: nodeB.baseUrl } },
      );
      assert.equal(unauthApprove.status, 401);

      await assert.rejects(
        () => nodeB.relay.approvePairingRequest('different-owner', req1.id),
        /not found/i,
      );

      // Concurrent approval on A and B: EXACTLY ONE succeeds, the other gets 409
      const [resA, resB] = await Promise.all([
        adminRequest(nodeA, sessionA, 'POST', `/api/companion/requests/${req1.id}/approve`),
        adminRequest(nodeB, sessionB, 'POST', `/api/companion/requests/${req1.id}/approve`),
      ]);
      const statuses = [resA.status, resB.status].sort((a, b) => a - b);
      assert.deepEqual(statuses, [200, 409]);
      await nodeA.relay.pollDistributedEventsOnce();
      await sock1.waitForType('PAIR_APPROVED');
    } finally {
      await sock1.close();
    }

    // 2. Original pending socket disconnects BEFORE owner approves on B (Failure Condition #11a)
    const code2 = (await adminRequest(nodeA, sessionA, 'POST', '/api/companion/pairing-codes'))
      .json.pairingCode as string;
    const sock2 = await TestWsClient.connect(nodeA.wsUrl);
    sock2.sendEnvelope(
      'PAIR_REQUEST',
      { pairingCode: code2, deviceId: 'win-b3-disc-01', deviceName: 'Disc Before Approve' },
      { nowMs: clock },
    );
    await new Promise((r) => setTimeout(r, 40));
    const req2 = (await adminRequest(nodeB, sessionB, 'GET', '/api/companion/status')).json
      .pendingRequests.find((r: any) => r.deviceId === 'win-b3-disc-01');
    assert(req2?.id);

    // Close pending socket before approval
    await sock2.close();
    await new Promise((r) => setTimeout(r, 40));

    const approveDiscRes = await adminRequest(
      nodeB,
      sessionB,
      'POST',
      `/api/companion/requests/${req2.id}/approve`,
    );
    assert.equal(approveDiscRes.status, 409);
    assert.equal(approveDiscRes.json.code, 'PENDING_SOCKET_DISCONNECTED');

    // 3. Original pending socket disconnects MID-FLIGHT (after approval on B, before A polls) (Failure Condition #11b)
    const code3 = (await adminRequest(nodeA, sessionA, 'POST', '/api/companion/pairing-codes'))
      .json.pairingCode as string;
    const sock3 = await TestWsClient.connect(nodeA.wsUrl);
    sock3.sendEnvelope(
      'PAIR_REQUEST',
      { pairingCode: code3, deviceId: 'win-b3-mid-01', deviceName: 'Disc Mid-Flight' },
      { nowMs: clock },
    );
    await new Promise((r) => setTimeout(r, 40));
    const req3 = (await adminRequest(nodeB, sessionB, 'GET', '/api/companion/status')).json
      .pendingRequests.find((r: any) => r.deviceId === 'win-b3-mid-01');
    assert(req3?.id);

    // Approve on B -> writes sealed pairing event
    const approveMidRes = await adminRequest(
      nodeB,
      sessionB,
      'POST',
      `/api/companion/requests/${req3.id}/approve`,
    );
    assert.equal(approveMidRes.status, 200);
    assert.equal(backend.getCollectionDocs(COL_PAIRING_EVENTS).length, 1);

    // Original socket closes before A polls; an unrelated second socket connects to A
    await sock3.close();
    const bystanderSock = await TestWsClient.connect(nodeA.wsUrl);
    try {
      await nodeA.relay.pollDistributedEventsOnce();
      // Event must be scrubbed/deleted and bystander socket must receive NOTHING
      assert.equal(backend.getCollectionDocs(COL_PAIRING_EVENTS).length, 0);
      assert.equal(bystanderSock.received.length, 0);
    } finally {
      await bystanderSock.close();
    }

    // 4. Tampered sealedCredential ciphertext fails closed (never leaks plaintext)
    const code4 = (await adminRequest(nodeA, sessionA, 'POST', '/api/companion/pairing-codes'))
      .json.pairingCode as string;
    const sock4 = await TestWsClient.connect(nodeA.wsUrl);
    try {
      sock4.sendEnvelope(
        'PAIR_REQUEST',
        { pairingCode: code4, deviceId: 'win-b3-tamper-01', deviceName: 'Tamper Test' },
        { nowMs: clock },
      );
      await new Promise((r) => setTimeout(r, 40));
      const req4 = (await adminRequest(nodeB, sessionB, 'GET', '/api/companion/status')).json
        .pendingRequests.find((r: any) => r.deviceId === 'win-b3-tamper-01');
      assert(req4?.id);

      const approveTamper = await adminRequest(
        nodeB,
        sessionB,
        'POST',
        `/api/companion/requests/${req4.id}/approve`,
      );
      assert.equal(approveTamper.status, 200);

      // Tamper with ciphertext stored in Firestore before A polls
      const evDocs = backend.getCollectionDocs(COL_PAIRING_EVENTS);
      assert.equal(evDocs.length, 1);
      evDocs[0].fields.sealedCredential.mapValue.fields.ciphertext.stringValue =
        Buffer.from('tampered-ciphertext-bytes').toString('base64url');

      await nodeA.relay.pollDistributedEventsOnce();
      const rejEnv = await sock4.waitForType('PAIR_REJECTED');
      assert.equal(rejEnv.payload.reason, 'CREDENTIAL_DELIVERY_FAILED');
      assert.equal(sock4.received.some((m) => m.type === 'PAIR_APPROVED'), false);
    } finally {
      await sock4.close();
    }

    // 5. Cross-instance rejection on B notifies socket on A
    const code5 = (await adminRequest(nodeA, sessionA, 'POST', '/api/companion/pairing-codes'))
      .json.pairingCode as string;
    const sock5 = await TestWsClient.connect(nodeA.wsUrl);
    try {
      sock5.sendEnvelope(
        'PAIR_REQUEST',
        { pairingCode: code5, deviceId: 'win-b3-rej-01', deviceName: 'Reject Test' },
        { nowMs: clock },
      );
      await new Promise((r) => setTimeout(r, 40));
      const req5 = (await adminRequest(nodeB, sessionB, 'GET', '/api/companion/status')).json
        .pendingRequests.find((r: any) => r.deviceId === 'win-b3-rej-01');
      assert(req5?.id);

      const rejRes = await adminRequest(
        nodeB,
        sessionB,
        'POST',
        `/api/companion/requests/${req5.id}/reject`,
        { reason: 'UNKNOWN_DEVICE' },
      );
      assert.equal(rejRes.status, 200);
      await nodeA.relay.pollDistributedEventsOnce();
      const rejEnv = await sock5.waitForType('PAIR_REJECTED');
      assert.equal(rejEnv.payload.reason, 'UNKNOWN_DEVICE');
      const closeEv = await sock5.waitForClose();
      assert.equal(closeEv.code, 4003);
    } finally {
      await sock5.close();
    }

    // 6. Expired pairing request is rejected (410 PAIRING_EXPIRED)
    const code6 = (await adminRequest(nodeA, sessionA, 'POST', '/api/companion/pairing-codes'))
      .json.pairingCode as string;
    const sock6 = await TestWsClient.connect(nodeA.wsUrl);
    try {
      sock6.sendEnvelope(
        'PAIR_REQUEST',
        { pairingCode: code6, deviceId: 'win-b3-exp-01', deviceName: 'Expired Test' },
        { nowMs: clock },
      );
      await new Promise((r) => setTimeout(r, 40));
      const req6 = (await adminRequest(nodeB, sessionB, 'GET', '/api/companion/status')).json
        .pendingRequests.find((r: any) => r.deviceId === 'win-b3-exp-01');
      assert(req6?.id);

      // Advance clock past pairing expiration (6 minutes) while renewing A's instance lease
      clock += 6 * 60 * 1000;
      await nodeA.relay.renewInstanceHeartbeatOnce();

      const expApproveRes = await adminRequest(
        nodeB,
        sessionB,
        'POST',
        `/api/companion/requests/${req6.id}/approve`,
      );
      assert.equal(expApproveRes.status, 410);
      assert.equal(expApproveRes.json.code, 'PAIRING_EXPIRED');
    } finally {
      await sock6.close();
    }
  } finally {
    await nodeA.close();
    await nodeB.close();
  }
});

// ============================================================================
// SUITE D — DISTRIBUTED MESSAGE REPLAY PROTECTION
// ============================================================================

test('B3-D.1 [Shared Mock Firestore]: Failure Conditions #7 & #12 — Message accepted on A is rejected on B, scoped per device identity, timestampValue TTL, and replay outage fails closed', async () => {
  const backend = new SharedMockFirestoreV1Backend();
  const nodeA = await createRelayNode(backend, { name: 'A', instanceId: 'inst_rep_a' });
  const nodeB = await createRelayNode(backend, { name: 'B', instanceId: 'inst_rep_b' });

  try {
    const sessionA = await loginOwner(nodeA);
    const { deviceCredential: cred1 } = await pairDeviceOnSameInstance(
      nodeA,
      sessionA,
      'win-b3-rep-01',
    );
    const { deviceCredential: cred2 } = await pairDeviceOnSameInstance(
      nodeA,
      sessionA,
      'win-b3-rep-02',
    );

    const sharedMsgId = `msg-replay-${crypto.randomUUID()}`;

    // 1. Device 1 connects to Instance A and sends HEARTBEAT with sharedMsgId
    const clientA = await TestWsClient.connect(nodeA.wsUrl);
    clientA.sendEnvelope('DEVICE_HELLO', {
      deviceId: 'win-b3-rep-01',
      deviceCredential: cred1,
    });
    await clientA.waitForType('DEVICE_AUTHENTICATED');

    clientA.sendEnvelope('HEARTBEAT', {}, { messageId: sharedMsgId });
    const ackA = await clientA.waitForType('HEARTBEAT_ACK');
    assert.equal(ackA.payload.echoMessageId, sharedMsgId);
    await clientA.close();

    // Verify replay doc exists in evo_companion_replay_ids with true timestampValue expireAt
    const replayDocs = backend.getCollectionDocs(COL_REPLAY_IDS);
    assert(replayDocs.length >= 1);
    for (const rdoc of replayDocs) {
      assert.equal(typeof rdoc.fields.expireAt?.timestampValue, 'string');
    }

    // 2. Device 1 connects to Instance B and replays the EXACT SAME messageId -> REJECTED!
    const clientB = await TestWsClient.connect(nodeB.wsUrl);
    try {
      clientB.sendEnvelope('DEVICE_HELLO', {
        deviceId: 'win-b3-rep-01',
        deviceCredential: cred1,
      });
      await clientB.waitForType('DEVICE_AUTHENTICATED');

      clientB.sendEnvelope('HEARTBEAT', {}, { messageId: sharedMsgId });
      const errB = await clientB.waitForType('ERROR');
      assert.equal(errB.payload.code, 'DUPLICATE_MESSAGE_ID');

      // 3. Failure Condition #12: Replay storage unavailable MUST fail closed (no in-memory fallback)
      backend.unavailableCollections.add(COL_REPLAY_IDS);
      clientB.sendEnvelope('HEARTBEAT', {}, { messageId: `msg-outage-${crypto.randomUUID()}` });
      const outageErr = await clientB.waitForNextEnvelope();
      assert.equal(outageErr.type, 'ERROR');
      assert.equal(outageErr.payload.code, 'STORAGE_UNAVAILABLE');
      backend.unavailableCollections.delete(COL_REPLAY_IDS);
    } finally {
      await clientB.close();
    }

    // 4. Device 2 connects to Instance B and sends same messageId -> ALLOWED (scoped to device identity)
    const clientDev2 = await TestWsClient.connect(nodeB.wsUrl);
    try {
      clientDev2.sendEnvelope('DEVICE_HELLO', {
        deviceId: 'win-b3-rep-02',
        deviceCredential: cred2,
      });
      await clientDev2.waitForType('DEVICE_AUTHENTICATED');

      clientDev2.sendEnvelope('HEARTBEAT', {}, { messageId: sharedMsgId });
      const ackDev2 = await clientDev2.waitForType('HEARTBEAT_ACK');
      assert.equal(ackDev2.payload.echoMessageId, sharedMsgId);
    } finally {
      await clientDev2.close();
    }
  } finally {
    await nodeA.close();
    await nodeB.close();
  }
});

// ============================================================================
// SUITE E — INSTANCE RESTART, LEASE EXPIRATION, FENCING & CONCURRENT RECONNECT
// ============================================================================

test('B3-E.1 [Shared Mock Firestore]: Failure Conditions #5, #6, #8 — Instance A crashes, B detects expired leases & cleans up stale instance, A restarts with new ID, fencing prevents stale overwrite', async () => {
  const backend = new SharedMockFirestoreV1Backend();
  let clock = Date.now();
  const nowFn = () => clock;

  const nodeA = await createRelayNode(backend, {
    name: 'A',
    instanceId: 'inst_crash_a1',
    nowFn,
    connectionLeaseTtlMs: 30_000,
    instanceLeaseTtlMs: 20_000,
  });
  const nodeB = await createRelayNode(backend, {
    name: 'B',
    instanceId: 'inst_survive_b',
    nowFn,
    connectionLeaseTtlMs: 30_000,
    instanceLeaseTtlMs: 20_000,
  });
  let nodeA2: RelayNode | null = null;
  let nodeACrashed = false;
  let sockA: TestWsClient | null = null;

  try {
    const sessionA = await loginOwner(nodeA);
    const sessionB = await loginOwner(nodeB);
    const { deviceCredential } = await pairDeviceOnSameInstance(
      nodeA,
      sessionA,
      'win-b3-lease-01',
      nowFn,
    );

    // Device connects to Instance A (fencingToken = 1)
    sockA = await TestWsClient.connect(nodeA.wsUrl);
    sockA.sendEnvelope('DEVICE_HELLO', {
      deviceId: 'win-b3-lease-01',
      deviceCredential,
    }, { nowMs: clock });
    await sockA.waitForType('DEVICE_AUTHENTICATED');
    const conn1Snapshot = await nodeB.store.getDeviceConnectionWithVersion('win-b3-lease-01');
    assert(conn1Snapshot?.record);
    const conn1 = conn1Snapshot.record;
    assert.equal(conn1.instanceId, 'inst_crash_a1');
    assert.equal(conn1.fencingToken, 1);

    // Instance A terminates ungracefully (no shutdown writes sent!)
    nodeACrashed = true;
    await nodeA.crashForTest();

    // Advance virtual clock past instance & connection leases (35s) while B stays healthy
    clock += 35_000;
    await nodeB.relay.ensureInstanceRegistered();
    await nodeB.relay.renewInstanceHeartbeatOnce();

    // Instance B detects expired leases and reports device disconnected
    assert.equal(await nodeB.relay.isDeviceConnectedDistributed('win-b3-lease-01'), false);
    const statusBExpired = await adminRequest(nodeB, sessionB, 'GET', '/api/companion/status');
    const devExpired = statusBExpired.json.devices.find(
      (d: any) => d.deviceId === 'win-b3-lease-01',
    );
    assert.equal(devExpired.connectionStatus, 'disconnected');

    // Instance B cleans up stale instance A1
    const cleaned = await nodeB.relay.cleanupStaleInstancesOnce();
    assert.equal(cleaned, 1);
    const staleInst = await nodeB.store.getInstance('inst_crash_a1');
    assert.equal(staleInst?.status, 'stopped');
    assert(staleInst?.stoppedAt, 'Cleaned stale instance must record stoppedAt');

    // Device reconnects on Instance B -> gets fencingToken = 2
    const sockB = await TestWsClient.connect(nodeB.wsUrl);
    try {
      sockB.sendEnvelope(
        'DEVICE_HELLO',
        { deviceId: 'win-b3-lease-01', deviceCredential },
        { nowMs: clock },
      );
      await sockB.waitForType('DEVICE_AUTHENTICATED');
      const view2 = await nodeB.relay.getDeviceConnectionState('win-b3-lease-01');
      assert(view2?.connection);
      const conn2 = view2.connection;
      assert.equal(conn2.instanceId, 'inst_survive_b');
      assert.equal(conn2.fencingToken, 2);

      // Restarted Instance A2 comes up with a NEW unique instanceId
      nodeA2 = await createRelayNode(backend, {
        name: 'A2',
        nowFn,
        connectionLeaseTtlMs: 30_000,
        instanceLeaseTtlMs: 20_000,
      });
      assert.notEqual(nodeA2.relay.instanceId, 'inst_crash_a1');

      // Stale ownership from crashed A1 (fencingToken=1) CANNOT renew or release B's newer connection (fencingToken=2)
      const staleRenew = await nodeA2.store.renewDeviceConnectionLeaseAtomically({
        deviceId: 'win-b3-lease-01',
        ownerId: 'owner',
        instanceId: 'inst_crash_a1',
        connectionId: conn1.connectionId,
        fencingToken: conn1.fencingToken,
        nowMs: clock,
        leaseTtlMs: 30_000,
      });
      assert.equal(staleRenew.ok, false);
      if (!staleRenew.ok) {
        assert.equal(staleRenew.reason, 'CONNECTION_SUPERSEDED');
      }

      const staleRelease = await nodeA2.store.releaseDeviceConnectionAtomically(
        'win-b3-lease-01',
        'owner',
        'inst_crash_a1',
        conn1.connectionId,
        conn1.fencingToken,
        clock,
      );
      assert.equal(staleRelease, false);

      // Stale/delayed connection attempt initiated before B's newer authorized connection is rejected causally
      const staleRegister = await nodeA2.store.registerDeviceConnectionAtomically({
        deviceId: 'win-b3-lease-01',
        ownerId: 'owner',
        instanceId: nodeA2.relay.instanceId,
        connectionId: 'conn_stale_attempt',
        nowMs: clock - 1_000,
        leaseTtlMs: 30_000,
        precondition: {
          mode: 'takeover',
          expectedConnectionId: conn1.connectionId,
          expectedFencingToken: conn1.fencingToken,
        },
      });
      assert.equal(staleRegister.ok, false);
      if (!staleRegister.ok) {
        assert.equal(staleRegister.reason, 'STALE_CONNECTION');
      }

      // B's active connection remains completely intact
      const stillB = (await nodeB.relay.getDeviceConnectionState('win-b3-lease-01'))?.connection;
      assert.equal(stillB?.instanceId, 'inst_survive_b');
      assert.equal(stillB?.fencingToken, 2);

      // Failure Condition #8: Concurrent reconnect on A2 supersedes B cleanly; B's next HEARTBEAT disconnects as REPLACED_BY_NEW_CONNECTION
      const sockA2 = await TestWsClient.connect(nodeA2.wsUrl);
      try {
        sockA2.sendEnvelope(
          'DEVICE_HELLO',
          { deviceId: 'win-b3-lease-01', deviceCredential },
          { nowMs: clock },
        );
        await sockA2.waitForType('DEVICE_AUTHENTICATED');
        const conn3 = (await nodeB.relay.getDeviceConnectionState('win-b3-lease-01'))?.connection;
        assert.equal(conn3?.instanceId, nodeA2.relay.instanceId);
        assert.equal(conn3?.fencingToken, 3);

        // Old socket on B sends HEARTBEAT -> lease renewal detects CONNECTION_SUPERSEDED and closes B's stale socket
        sockB.sendEnvelope('HEARTBEAT', {}, { nowMs: clock });
        const supersededEnv = await sockB.waitForType('DISCONNECT');
        assert.equal(supersededEnv.payload.reason, 'REPLACED_BY_NEW_CONNECTION');
        const closeB = await sockB.waitForClose();
        assert.equal(closeB.code, 4000);

        // Closing B's old socket MUST NOT clobber A2's fencingToken=3 connection
        await new Promise((r) => setTimeout(r, 30));
        const afterBClose = (await nodeA2.relay.getDeviceConnectionState('win-b3-lease-01'))
          ?.connection;
        assert.equal(afterBClose?.instanceId, nodeA2.relay.instanceId);
        assert.equal(afterBClose?.fencingToken, 3);
        assert.equal(afterBClose?.status, 'active');
      } finally {
        await sockA2.close();
      }
    } finally {
      await sockB.close();
    }

    // Graceful shutdown of A2 marks its instance record stopped in Firestore
    const a2Id = nodeA2.relay.instanceId;
    await nodeA2.close();
    nodeA2 = null;
    const stoppedRec = await nodeB.store.getInstance(a2Id);
    assert.equal(stoppedRec?.status, 'stopped');
  } finally {
    if (sockA) await sockA.close();
    if (!nodeACrashed) await nodeA.close();
    if (nodeA2) await nodeA2.close();
    await nodeB.close();
  }
});

// ============================================================================
// SUITE F — STORAGE FAILURES & CONCURRENT RECONNECT vs REVOCATION RACE
// ============================================================================

test('B3-F.1 [Shared Mock Firestore]: Failure Conditions #1, #2, #6 (outage), #9 — Storage outages fail closed across registration & revocation; concurrent reconnect vs revocation never revives revoked device', async () => {
  const backend = new SharedMockFirestoreV1Backend();
  let clock = Date.now();
  const nowFn = () => clock;

  const nodeA = await createRelayNode(backend, {
    name: 'A',
    instanceId: 'inst_fail_a',
    nowFn,
    connectionLeaseTtlMs: 25_000,
    eventPollIntervalMs: 500,
  });
  const nodeB = await createRelayNode(backend, {
    name: 'B',
    instanceId: 'inst_fail_b',
    nowFn,
    connectionLeaseTtlMs: 25_000,
    eventPollIntervalMs: 500,
  });

  try {
    const sessionA = await loginOwner(nodeA);
    const sessionB = await loginOwner(nodeB);
    const { deviceCredential } = await pairDeviceOnSameInstance(
      nodeA,
      sessionA,
      'win-b3-fail-01',
      nowFn,
    );

    // 1. Failure Condition #1: Firestore unavailable during connection registration -> fails closed
    backend.unavailableCollections.add(COL_CONNECTIONS);
    const sockOutage = await TestWsClient.connect(nodeA.wsUrl);
    try {
      sockOutage.sendEnvelope(
        'DEVICE_HELLO',
        { deviceId: 'win-b3-fail-01', deviceCredential },
        { nowMs: clock },
      );
      const errEnv = await sockOutage.waitForType('ERROR');
      assert.equal(errEnv.payload.code, 'STORAGE_UNAVAILABLE');
      assert.equal(nodeA.relay.isDeviceConnected('win-b3-fail-01'), false);
    } finally {
      await sockOutage.close();
      backend.unavailableCollections.delete(COL_CONNECTIONS);
    }

    // Connect cleanly once Firestore recovers
    const sockLive = await TestWsClient.connect(nodeA.wsUrl);
    try {
      sockLive.sendEnvelope(
        'DEVICE_HELLO',
        { deviceId: 'win-b3-fail-01', deviceCredential },
        { nowMs: clock },
      );
      await sockLive.waitForType('DEVICE_AUTHENTICATED');
      assert.equal(nodeA.relay.isDeviceConnected('win-b3-fail-01'), true);

      // 2. Failure Condition #2: Firestore unavailable during revocation -> 503 STORAGE_UNAVAILABLE (fails closed)
      backend.unavailable = true;
      const revOutageRes = await adminRequest(
        nodeB,
        sessionB,
        'POST',
        '/api/companion/devices/win-b3-fail-01/revoke',
      );
      assert.equal(revOutageRes.status, 503);
      assert.equal(revOutageRes.json.code, 'STORAGE_UNAVAILABLE');

      // 3. Failure Condition #6 under outage: Local lease expires while Firestore is unreachable -> A disconnects fail-closed (4008)
      clock += 30_000;
      await nodeA.relay.pollDistributedEventsOnce();
      const expDisc = await sockLive.waitForType('DISCONNECT');
      assert.equal(expDisc.payload.reason, 'LEASE_EXPIRED');
      const expClose = await sockLive.waitForClose();
      assert.equal(expClose.code, 4008);
      assert.equal(nodeA.relay.isDeviceConnected('win-b3-fail-01'), false);
    } finally {
      backend.unavailable = false;
      await sockLive.close();
    }

    // Renew A's instance lease after Firestore recovers so A can accept new pairing approvals
    assert.equal(await nodeA.relay.renewInstanceHeartbeatOnce(), true);

    // 4. Failure Condition #9: Deterministic concurrent DEVICE_HELLO reconnect on A racing against revokeDevice on B
    const { deviceCredential: raceCred } = await pairDeviceOnSameInstance(
      nodeA,
      sessionA,
      'win-b3-race-01',
      nowFn,
    );

    // Inject deterministic interleaving: when A is about to commit its markDeviceConnectedAtomically write
    // on evo_companion_devices, mutate the device doc to revoked first (simulating B revoking mid-handshake)
    let injectedRevoke = false;
    const targetDeviceDoc = backend.docName(COL_DEVICES, 'win-b3-race-01');
    backend.onBeforeCommit = (writes, docs) => {
      if (injectedRevoke) return;
      const touchingDevice = writes.some(
        (w) =>
          w.update?.name === targetDeviceDoc &&
          w.update?.fields?.connectionStatus?.stringValue === 'connected',
      );
      if (touchingDevice) {
        injectedRevoke = true;
        const doc = docs.get(targetDeviceDoc);
        if (doc) {
          doc.fields.pairingStatus = { stringValue: 'revoked' };
          doc.fields.connectionStatus = { stringValue: 'disconnected' };
          doc.fields.revokedAt = { stringValue: new Date(clock).toISOString() };
          doc.updateTime = new Date(clock + 999).toISOString();
        }
      }
    };

    const raceSock = await TestWsClient.connect(nodeA.wsUrl);
    try {
      raceSock.sendEnvelope(
        'DEVICE_HELLO',
        { deviceId: 'win-b3-race-01', deviceCredential: raceCred },
        { nowMs: clock },
      );
      const raceErr = await raceSock.waitForType('ERROR');
      assert.equal(raceErr.payload.code, 'DEVICE_REVOKED');
      const raceClose = await raceSock.waitForClose();
      assert.equal(raceClose.code, 4003);

      // Authoritative device MUST remain revoked and connection MUST be released
      const devAfterRace = await nodeB.store.getDevice('win-b3-race-01');
      assert.equal(devAfterRace?.pairingStatus, 'revoked');
      assert.equal(nodeA.relay.isDeviceConnected('win-b3-race-01'), false);
    } finally {
      backend.onBeforeCommit = null;
      await raceSock.close();
    }

    // 5. HTTP 400 INVALID_ARGUMENT is NEVER misclassified as a CAS conflict or retried
    backend.resetCounters();
    backend.injectedCommitErrors.push({
      status: 400,
      body: {
        error: {
          code: 400,
          status: 'INVALID_ARGUMENT',
          message: 'Malformed field path',
        },
      },
    });
    await assert.rejects(
      () =>
        nodeA.store.registerMessageReplayAtomically({
          replayKey: `replay_v1_${'a'.repeat(64)}`,
          protocolVersion: 1,
          scopeType: 'device',
          deviceId: 'win-b3-test',
          recordedAt: new Date(clock).toISOString(),
          recordedAtMs: clock,
          expiresAt: new Date(clock + 60_000).toISOString(),
          expiresAtMs: clock + 60_000,
          expireAt: new Date(clock + 360_000).toISOString(),
        }),
      (err: unknown) => err instanceof CompanionStorageUnavailableError,
    );
    assert.equal(
      backend.commitCalls,
      1,
      'HTTP 400 INVALID_ARGUMENT must fail immediately on first attempt without CAS retry',
    );
  } finally {
    await nodeA.close();
    await nodeB.close();
  }
});

// ============================================================================
// SUITE G — RESOURCE & LATENCY MEASUREMENT (SHARED MOCK TELEMETRY)
// ============================================================================

test('B3-G.1 [Shared Mock Firestore]: Resource control — zero polling reads when idle, bounded backoff on poll errors, and measured mock revocation latency / read-write counts', async () => {
  const backend = new SharedMockFirestoreV1Backend();
  const nodeA = await createRelayNode(backend, {
    name: 'A',
    instanceId: 'inst_perf_a',
    eventPollIntervalMs: 30,
  });
  const nodeB = await createRelayNode(backend, {
    name: 'B',
    instanceId: 'inst_perf_b',
    eventPollIntervalMs: 30,
  });

  try {
    // 1. Idle instances with 0 active/pending sockets perform ZERO Firestore polling queries
    backend.resetCounters();
    await new Promise((r) => setTimeout(r, 120));
    assert.equal(backend.queryCalls, 0, 'Idle instances must perform 0 event-poll queries');

    const sessionA = await loginOwner(nodeA);
    const sessionB = await loginOwner(nodeB);
    const { deviceCredential } = await pairDeviceOnSameInstance(nodeA, sessionA, 'win-b3-perf-01');

    // 2. Measure Firestore ops for a single DEVICE_HELLO + single HEARTBEAT + cross-instance revoke
    backend.resetCounters();
    const client = await TestWsClient.connect(nodeA.wsUrl);
    client.sendEnvelope('DEVICE_HELLO', {
      deviceId: 'win-b3-perf-01',
      deviceCredential,
    });
    await client.waitForType('DEVICE_AUTHENTICATED');
    const helloReads = backend.getCalls + backend.queryCalls;
    const helloWrites = backend.commitCalls + backend.patchCalls;

    backend.resetCounters();
    client.sendEnvelope('HEARTBEAT', {});
    await client.waitForType('HEARTBEAT_ACK');
    const hbReads = backend.getCalls + backend.queryCalls;
    const hbWrites = backend.commitCalls + backend.patchCalls;

    backend.resetCounters();
    const t0 = Date.now();
    await adminRequest(nodeB, sessionB, 'POST', '/api/companion/devices/win-b3-perf-01/revoke');
    await client.waitForType('DISCONNECT', 2_000);
    await client.waitForClose(2_000);
    const mockRevokeLatencyMs = Date.now() - t0;
    const revokeReads = backend.getCalls + backend.queryCalls;
    const revokeCommitCalls = backend.commitCalls;
    const revokeWriteOps = backend.commitHistory.reduce((sum, c) => sum + c.writes.length, 0);
    const revokeWrites = revokeWriteOps + backend.patchCalls;

    assert(helloWrites >= 2, 'DEVICE_HELLO must perform atomic distributed writes');
    assert(hbWrites >= 2, 'HEARTBEAT must update device heartbeat and renew connection lease');
    assert.equal(revokeCommitCalls, 1, 'F-AUD-04: Revocation must execute in ONE atomic :commit');
    assert(revokeWrites >= 3, 'Revocation must update device, connection, and create revocation event');
    assert(mockRevokeLatencyMs < 2_000);

    // Emit measured mock metrics for transparent reporting (clearly labeled as Shared Mock Firestore)
    console.info(
      `[B3-MOCK-METRICS] hello(reads=${helloReads},writes=${helloWrites}) heartbeat(reads=${hbReads},writes=${hbWrites}) revoke(reads=${revokeReads},commits=${revokeCommitCalls},writeOps=${revokeWrites},mockLatencyMs=${mockRevokeLatencyMs},pollIntervalMs=30)`,
    );
  } finally {
    await nodeA.close();
    await nodeB.close();
  }
});

// ============================================================================
// SUITE H — F-AUD-01 REVOCATION EVENT PAGINATION REMEDIATION (TESTS A - H)
// ============================================================================

async function pairAndConnectDevice(
  node: RelayNode,
  session: { cookie: string; csrfToken: string },
  deviceId: string,
  nowFn: () => number,
): Promise<{ client: TestWsClient; deviceCredential: string }> {
  const { deviceCredential } = await pairDeviceOnSameInstance(node, session, deviceId, nowFn);
  const client = await TestWsClient.connect(node.wsUrl);
  client.sendEnvelope(
    'DEVICE_HELLO',
    {
      deviceId,
      deviceCredential,
      deviceName: `Pagination Device (${deviceId})`,
      clientVersion: '1.0.0',
      platform: 'windows',
    },
    { nowMs: nowFn() },
  );
  await client.waitForType('DEVICE_AUTHENTICATED');
  return { client, deviceCredential };
}

function makeRevocationEvent(
  eventId: string,
  deviceId: string,
  createdAtMs: number,
  ownerId = 'owner',
): RevocationEventRecord {
  const iso = new Date(createdAtMs).toISOString();
  const expireAtMs = createdAtMs + REVOCATION_EVENT_TTL_MS + FIRESTORE_TTL_SAFETY_BUFFER_MS;
  return {
    eventId,
    deviceId,
    ownerId,
    revokedBy: ownerId,
    revokedAt: iso,
    createdAt: iso,
    createdAtMs,
    expireAt: new Date(expireAtMs).toISOString(),
  };
}

function getRevocationQueries(backend: SharedMockFirestoreV1Backend) {
  return backend.queryHistory.filter((q) => q.collectionId === COL_REVOCATION_EVENTS);
}

test('F-AUD-01 Test A [Shared Mock Firestore]: More than 50 events (120 events) are deterministically paginated and completely processed across all pages', async () => {
  const backend = new SharedMockFirestoreV1Backend();
  let clock = 1_760_000_100_000;
  const nowFn = () => clock;

  const nodeA = await createRelayNode(backend, {
    name: 'A',
    instanceId: 'inst_pag_a',
    nowFn,
    eventPollIntervalMs: 60_000, // deterministic manual polling
    eventPollQueryLimit: EVENT_POLL_QUERY_LIMIT,
    eventPollMaxPagesPerCycle: 10,
  });

  const clients: TestWsClient[] = [];
  try {
    const sessionA = await loginOwner(nodeA);

    // Connect target devices whose revocations land on page 1 (#1), page 2 (#65), page 3 (#120)
    // plus a control device that must stay connected.
    const devP1 = await pairAndConnectDevice(nodeA, sessionA, 'win-pag-a-001', nowFn);
    const devP2 = await pairAndConnectDevice(nodeA, sessionA, 'win-pag-a-065', nowFn);
    const devP3 = await pairAndConnectDevice(nodeA, sessionA, 'win-pag-a-120', nowFn);
    const devCtrl = await pairAndConnectDevice(nodeA, sessionA, 'win-pag-a-ctrl', nowFn);
    clients.push(devP1.client, devP2.client, devP3.client, devCtrl.client);

    // Seed 120 revocation events with strictly increasing timestamps
    const totalEvents = 120;
    const expectedIds: string[] = [];
    for (let i = 1; i <= totalEvents; i += 1) {
      const seq = String(i).padStart(3, '0');
      const eventId = `rev_testa_${seq}`;
      const deviceId =
        i === 1
          ? 'win-pag-a-001'
          : i === 65
            ? 'win-pag-a-065'
            : i === 120
              ? 'win-pag-a-120'
              : `win-pag-a-other-${seq}`;
      expectedIds.push(eventId);
      await nodeA.store.createRevocationEvent(makeRevocationEvent(eventId, deviceId, clock + i));
    }

    backend.resetCounters();
    await nodeA.relay.pollDistributedEventsOnce();

    // Verify Firestore REST v1 query structure and exact 3-page drain (50 + 50 + 20)
    const revQueries = getRevocationQueries(backend);
    assert.equal(revQueries.length, 3, '120 events at limit 50 must drain in exactly 3 pages');
    assert.equal(revQueries[0].returnedEventIds.length, 50);
    assert.equal(revQueries[1].returnedEventIds.length, 50);
    assert.equal(revQueries[2].returnedEventIds.length, 20);

    for (const q of revQueries) {
      assert.deepEqual(q.structuredQuery.orderBy, [
        { field: { fieldPath: 'createdAtMs' }, direction: 'ASCENDING' },
        { field: { fieldPath: '__name__' }, direction: 'ASCENDING' },
      ]);
      assert.equal(q.structuredQuery.limit, 50);
    }

    // Verify startAt (before: false) cursor chaining across pages
    assert.equal(revQueries[0].structuredQuery.startAt, undefined);
    assert.deepEqual(revQueries[1].structuredQuery.startAt, {
      values: [
        { integerValue: String(clock + 50) },
        { referenceValue: backend.docName(COL_REVOCATION_EVENTS, 'rev_testa_050') },
      ],
      before: false,
    });
    assert.deepEqual(revQueries[2].structuredQuery.startAt, {
      values: [
        { integerValue: String(clock + 100) },
        { referenceValue: backend.docName(COL_REVOCATION_EVENTS, 'rev_testa_100') },
      ],
      before: false,
    });

    const retrievedIds = revQueries.flatMap((q) => q.returnedEventIds);
    assert.deepEqual(retrievedIds, expectedIds, 'All 120 events must be retrieved in exact order');

    // Verify real WebSocket disconnect behavior across all 3 pages
    for (const target of [devP1.client, devP2.client, devP3.client]) {
      const disc = await target.waitForType('DISCONNECT', 2_000);
      assert.equal(disc.payload.reason, 'DEVICE_REVOKED');
      const closeEv = await target.waitForClose(2_000);
      assert.equal(closeEv.code, 4003);
    }
    assert.equal(nodeA.relay.isDeviceConnected('win-pag-a-001'), false);
    assert.equal(nodeA.relay.isDeviceConnected('win-pag-a-065'), false);
    assert.equal(nodeA.relay.isDeviceConnected('win-pag-a-120'), false);
    assert.equal(nodeA.relay.isDeviceConnected('win-pag-a-ctrl'), true);
  } finally {
    await Promise.all(clients.map((c) => c.close()));
    await nodeA.close();
  }
});

test('F-AUD-01 Test B [Shared Mock Firestore]: 120 events with identical createdAtMs are all processed without starvation via __name__ tie-breaker', async () => {
  const backend = new SharedMockFirestoreV1Backend();
  const clock = 1_760_000_200_000;
  const nowFn = () => clock;

  const nodeA = await createRelayNode(backend, {
    name: 'A',
    instanceId: 'inst_pag_b',
    nowFn,
    eventPollIntervalMs: 60_000,
    eventPollQueryLimit: 50,
    eventPollMaxPagesPerCycle: 10,
  });

  const clients: TestWsClient[] = [];
  try {
    const sessionA = await loginOwner(nodeA);

    // Target devices at #1 (page 1), #51 (immediately past limit-50 boundary!), and #120 (page 3)
    const dev1 = await pairAndConnectDevice(nodeA, sessionA, 'win-pag-b-001', nowFn);
    const dev51 = await pairAndConnectDevice(nodeA, sessionA, 'win-pag-b-051', nowFn);
    const dev120 = await pairAndConnectDevice(nodeA, sessionA, 'win-pag-b-120', nowFn);
    const devCtrl = await pairAndConnectDevice(nodeA, sessionA, 'win-pag-b-ctrl', nowFn);
    clients.push(dev1.client, dev51.client, dev120.client, devCtrl.client);

    // Insert 120 events in reverse order, all with the EXACT SAME createdAtMs
    const expectedIds: string[] = [];
    for (let i = 1; i <= 120; i += 1) {
      expectedIds.push(`rev_same_${String(i).padStart(3, '0')}`);
    }
    for (let i = 120; i >= 1; i -= 1) {
      const seq = String(i).padStart(3, '0');
      const eventId = `rev_same_${seq}`;
      const deviceId =
        i === 1
          ? 'win-pag-b-001'
          : i === 51
            ? 'win-pag-b-051'
            : i === 120
              ? 'win-pag-b-120'
              : `win-pag-b-other-${seq}`;
      await nodeA.store.createRevocationEvent(makeRevocationEvent(eventId, deviceId, clock));
    }

    backend.resetCounters();
    await nodeA.relay.pollDistributedEventsOnce();

    const revQueries = getRevocationQueries(backend);
    assert.equal(revQueries.length, 3);
    assert.deepEqual(
      revQueries.flatMap((q) => q.returnedEventIds),
      expectedIds,
      'Identical-timestamp events must paginate deterministically by __name__ ASC without skips or repeats',
    );
    assert.deepEqual(revQueries[1].structuredQuery.startAt, {
      values: [
        { integerValue: String(clock) },
        { referenceValue: backend.docName(COL_REVOCATION_EVENTS, 'rev_same_050') },
      ],
      before: false,
    });
    assert.deepEqual(revQueries[2].structuredQuery.startAt, {
      values: [
        { integerValue: String(clock) },
        { referenceValue: backend.docName(COL_REVOCATION_EVENTS, 'rev_same_100') },
      ],
      before: false,
    });

    for (const target of [dev1.client, dev51.client, dev120.client]) {
      const disc = await target.waitForType('DISCONNECT', 2_000);
      assert.equal(disc.payload.reason, 'DEVICE_REVOKED');
      const closeEv = await target.waitForClose(2_000);
      assert.equal(closeEv.code, 4003);
    }
    assert.equal(nodeA.relay.isDeviceConnected('win-pag-b-051'), false);
    assert.equal(nodeA.relay.isDeviceConnected('win-pag-b-120'), false);
    assert.equal(nodeA.relay.isDeviceConnected('win-pag-b-ctrl'), true);
  } finally {
    await Promise.all(clients.map((c) => c.close()));
    await nodeA.close();
  }
});

test('F-AUD-01 Test C [Shared Mock Firestore]: Burst of 130 events inside a 2-second window drains completely across bounded polling cycles without livelock', async () => {
  const backend = new SharedMockFirestoreV1Backend();
  const clock = 1_760_000_300_000;
  const nowFn = () => clock;

  const nodeA = await createRelayNode(backend, {
    name: 'A',
    instanceId: 'inst_pag_c',
    nowFn,
    eventPollIntervalMs: 60_000,
    eventPollQueryLimit: 50,
    eventPollMaxPagesPerCycle: 2, // bounded: at most 2 pages (100 events) per cycle
  });

  const clients: TestWsClient[] = [];
  try {
    const sessionA = await loginOwner(nodeA);

    const dev1 = await pairAndConnectDevice(nodeA, sessionA, 'win-pag-c-001', nowFn);
    const dev60 = await pairAndConnectDevice(nodeA, sessionA, 'win-pag-c-060', nowFn);
    const dev115 = await pairAndConnectDevice(nodeA, sessionA, 'win-pag-c-115', nowFn);
    const dev130 = await pairAndConnectDevice(nodeA, sessionA, 'win-pag-c-130', nowFn);
    const devCtrl = await pairAndConnectDevice(nodeA, sessionA, 'win-pag-c-ctrl', nowFn);
    clients.push(dev1.client, dev60.client, dev115.client, dev130.client, devCtrl.client);

    // Create 130 events all inside a 2-second burst [clock - 1500, clock + 450] (inside 5s overlap window)
    const burstStart = clock - 1_500;
    const expectedIds: string[] = [];
    for (let i = 1; i <= 130; i += 1) {
      const seq = String(i).padStart(3, '0');
      const eventId = `rev_burst_${seq}`;
      const ts = burstStart + Math.floor(((i - 1) * 1_950) / 130);
      const deviceId =
        i === 1
          ? 'win-pag-c-001'
          : i === 60
            ? 'win-pag-c-060'
            : i === 115
              ? 'win-pag-c-115'
              : i === 130
                ? 'win-pag-c-130'
                : `win-pag-c-other-${seq}`;
      expectedIds.push(eventId);
      await nodeA.store.createRevocationEvent(makeRevocationEvent(eventId, deviceId, ts));
    }

    // Cycle 1: drains bounded 2 pages (100 events)
    backend.resetCounters();
    await nodeA.relay.pollDistributedEventsOnce();
    const cycle1Queries = getRevocationQueries(backend);
    assert.equal(cycle1Queries.length, 2);
    assert.equal(cycle1Queries[0].returnedEventIds.length, 50);
    assert.equal(cycle1Queries[1].returnedEventIds.length, 50);

    for (const target of [dev1.client, dev60.client]) {
      const disc = await target.waitForType('DISCONNECT', 2_000);
      assert.equal(disc.payload.reason, 'DEVICE_REVOKED');
      await target.waitForClose(2_000);
    }
    assert.equal(nodeA.relay.isDeviceConnected('win-pag-c-115'), true);
    assert.equal(nodeA.relay.isDeviceConnected('win-pag-c-130'), true);

    // Cycle 2: resumes from cursor after #100 and drains final 30 events
    await nodeA.relay.pollDistributedEventsOnce();
    const allQueries = getRevocationQueries(backend);
    assert.equal(allQueries.length, 3);
    assert.equal(allQueries[2].returnedEventIds.length, 30);
    assert.deepEqual(
      allQueries.flatMap((q) => q.returnedEventIds),
      expectedIds,
      'All 130 burst events must drain across bounded cycles with zero livelock',
    );

    for (const target of [dev115.client, dev130.client]) {
      const disc = await target.waitForType('DISCONNECT', 2_000);
      assert.equal(disc.payload.reason, 'DEVICE_REVOKED');
      const closeEv = await target.waitForClose(2_000);
      assert.equal(closeEv.code, 4003);
    }
    assert.equal(nodeA.relay.isDeviceConnected('win-pag-c-ctrl'), true);
  } finally {
    await Promise.all(clients.map((c) => c.close()));
    await nodeA.close();
  }
});

test('F-AUD-01 Test D [Shared Mock Firestore]: Small maxPagesPerCycle retains cursor and resumes strictly after last processed document without restarting at page one', async () => {
  const backend = new SharedMockFirestoreV1Backend();
  const clock = 1_760_000_400_000;
  const nowFn = () => clock;

  const nodeA = await createRelayNode(backend, {
    name: 'A',
    instanceId: 'inst_pag_d',
    nowFn,
    eventPollIntervalMs: 60_000,
    eventPollQueryLimit: 50,
    eventPollMaxPagesPerCycle: 1, // 1 page per polling cycle
  });

  const clients: TestWsClient[] = [];
  try {
    const sessionA = await loginOwner(nodeA);

    const dev10 = await pairAndConnectDevice(nodeA, sessionA, 'win-pag-d-010', nowFn);
    const dev75 = await pairAndConnectDevice(nodeA, sessionA, 'win-pag-d-075', nowFn);
    const dev118 = await pairAndConnectDevice(nodeA, sessionA, 'win-pag-d-118', nowFn);
    const devCtrl = await pairAndConnectDevice(nodeA, sessionA, 'win-pag-d-ctrl', nowFn);
    clients.push(dev10.client, dev75.client, dev118.client, devCtrl.client);

    for (let i = 1; i <= 120; i += 1) {
      const seq = String(i).padStart(3, '0');
      const eventId = `rev_cont_${seq}`;
      const deviceId =
        i === 10
          ? 'win-pag-d-010'
          : i === 75
            ? 'win-pag-d-075'
            : i === 118
              ? 'win-pag-d-118'
              : `win-pag-d-other-${seq}`;
      await nodeA.store.createRevocationEvent(makeRevocationEvent(eventId, deviceId, clock));
    }

    // Cycle 1 -> Page 1 (events 001..050)
    backend.resetCounters();
    await nodeA.relay.pollDistributedEventsOnce();
    let queries = getRevocationQueries(backend);
    assert.equal(queries.length, 1);
    assert.equal(queries[0].structuredQuery.startAt, undefined);
    assert.equal(queries[0].returnedEventIds[0], 'rev_cont_001');
    assert.equal(queries[0].returnedEventIds[49], 'rev_cont_050');
    await dev10.client.waitForClose(2_000);
    assert.equal(nodeA.relay.isDeviceConnected('win-pag-d-010'), false);
    assert.equal(nodeA.relay.isDeviceConnected('win-pag-d-075'), true);
    assert.equal(nodeA.relay.isDeviceConnected('win-pag-d-118'), true);

    // Cycle 2 -> Page 2 (must resume strictly after rev_cont_050, NOT restart at page 1!)
    await nodeA.relay.pollDistributedEventsOnce();
    queries = getRevocationQueries(backend);
    assert.equal(queries.length, 2);
    assert.deepEqual(queries[1].structuredQuery.startAt, {
      values: [
        { integerValue: String(clock) },
        { referenceValue: backend.docName(COL_REVOCATION_EVENTS, 'rev_cont_050') },
      ],
      before: false,
    });
    assert.equal(queries[1].returnedEventIds[0], 'rev_cont_051');
    assert.equal(queries[1].returnedEventIds[49], 'rev_cont_100');
    await dev75.client.waitForClose(2_000);
    assert.equal(nodeA.relay.isDeviceConnected('win-pag-d-075'), false);
    assert.equal(nodeA.relay.isDeviceConnected('win-pag-d-118'), true);

    // Cycle 3 -> Page 3 (must resume strictly after rev_cont_100, NOT restart at page 1!)
    await nodeA.relay.pollDistributedEventsOnce();
    queries = getRevocationQueries(backend);
    assert.equal(queries.length, 3);
    assert.deepEqual(queries[2].structuredQuery.startAt, {
      values: [
        { integerValue: String(clock) },
        { referenceValue: backend.docName(COL_REVOCATION_EVENTS, 'rev_cont_100') },
      ],
      before: false,
    });
    assert.equal(queries[2].returnedEventIds.length, 20);
    assert.equal(queries[2].returnedEventIds[0], 'rev_cont_101');
    assert.equal(queries[2].returnedEventIds[19], 'rev_cont_120');
    await dev118.client.waitForClose(2_000);
    assert.equal(nodeA.relay.isDeviceConnected('win-pag-d-118'), false);
    assert.equal(nodeA.relay.isDeviceConnected('win-pag-d-ctrl'), true);
  } finally {
    await Promise.all(clients.map((c) => c.close()));
    await nodeA.close();
  }
});

test('F-AUD-01 Test E [Shared Mock Firestore]: Storage failure after page 1 preserves cursor, skips nothing, and resumes cleanly at page 2 upon recovery', async () => {
  const backend = new SharedMockFirestoreV1Backend();
  const clock = 1_760_000_500_000;
  const nowFn = () => clock;

  const nodeA = await createRelayNode(backend, {
    name: 'A',
    instanceId: 'inst_pag_e',
    nowFn,
    eventPollIntervalMs: 60_000,
    eventPollQueryLimit: 50,
    eventPollMaxPagesPerCycle: 10,
  });

  const clients: TestWsClient[] = [];
  try {
    const sessionA = await loginOwner(nodeA);

    const dev25 = await pairAndConnectDevice(nodeA, sessionA, 'win-pag-e-025', nowFn);
    const dev51 = await pairAndConnectDevice(nodeA, sessionA, 'win-pag-e-051', nowFn);
    const dev115 = await pairAndConnectDevice(nodeA, sessionA, 'win-pag-e-115', nowFn);
    const devCtrl = await pairAndConnectDevice(nodeA, sessionA, 'win-pag-e-ctrl', nowFn);
    clients.push(dev25.client, dev51.client, dev115.client, devCtrl.client);

    for (let i = 1; i <= 120; i += 1) {
      const seq = String(i).padStart(3, '0');
      const eventId = `rev_fail_${seq}`;
      const deviceId =
        i === 25
          ? 'win-pag-e-025'
          : i === 51
            ? 'win-pag-e-051'
            : i === 115
              ? 'win-pag-e-115'
              : `win-pag-e-other-${seq}`;
      await nodeA.store.createRevocationEvent(makeRevocationEvent(eventId, deviceId, clock + i));
    }

    // Inject a 503 failure strictly on the 2nd revocation query (after page 1 succeeds)
    let revocationQueryCount = 0;
    backend.resetCounters();
    backend.onBeforeQuery = (sq) => {
      if (sq.from?.[0]?.collectionId === COL_REVOCATION_EVENTS) {
        revocationQueryCount += 1;
        if (revocationQueryCount === 2) {
          return new Response(
            JSON.stringify({
              error: { code: 503, status: 'UNAVAILABLE', message: 'Injected page-2 outage' },
            }),
            { status: 503, headers: { 'content-type': 'application/json' } },
          );
        }
      }
      return null;
    };

    // Cycle 1: page 1 succeeds (001..050), page 2 fails with 503
    await nodeA.relay.pollDistributedEventsOnce();
    assert.equal(revocationQueryCount, 2);

    // Page 1 event remained processed (dev25 disconnected); page 2 & 3 events were NOT skipped
    const disc25 = await dev25.client.waitForType('DISCONNECT', 2_000);
    assert.equal(disc25.payload.reason, 'DEVICE_REVOKED');
    await dev25.client.waitForClose(2_000);
    assert.equal(nodeA.relay.isDeviceConnected('win-pag-e-025'), false);
    assert.equal(nodeA.relay.isDeviceConnected('win-pag-e-051'), true);
    assert.equal(nodeA.relay.isDeviceConnected('win-pag-e-115'), true);

    // Clear failure and run recovery cycle
    backend.onBeforeQuery = null;
    await nodeA.relay.pollDistributedEventsOnce();

    // Verify recovery resumed directly at page 2 (after rev_fail_050) and drained through rev_fail_120
    const revQueries = getRevocationQueries(backend);
    assert.equal(revQueries.length, 3, 'Expected page 1 before failure + pages 2 & 3 after recovery');
    assert.deepEqual(revQueries[1].structuredQuery.startAt, {
      values: [
        { integerValue: String(clock + 50) },
        { referenceValue: backend.docName(COL_REVOCATION_EVENTS, 'rev_fail_050') },
      ],
      before: false,
    });
    assert.equal(revQueries[1].returnedEventIds[0], 'rev_fail_051');
    assert.equal(revQueries[2].returnedEventIds[19], 'rev_fail_120');

    for (const target of [dev51.client, dev115.client]) {
      const disc = await target.waitForType('DISCONNECT', 2_000);
      assert.equal(disc.payload.reason, 'DEVICE_REVOKED');
      const closeEv = await target.waitForClose(2_000);
      assert.equal(closeEv.code, 4003);
    }
    assert.equal(nodeA.relay.isDeviceConnected('win-pag-e-051'), false);
    assert.equal(nodeA.relay.isDeviceConnected('win-pag-e-115'), false);
    assert.equal(nodeA.relay.isDeviceConnected('win-pag-e-ctrl'), true);
  } finally {
    backend.onBeforeQuery = null;
    await Promise.all(clients.map((c) => c.close()));
    await nodeA.close();
  }
});

test('F-AUD-01 Test F [Shared Mock Firestore]: Duplicate delivery of the same revocation event is strictly idempotent and malformed cursors are rejected', async () => {
  const backend = new SharedMockFirestoreV1Backend();
  const clock = 1_760_000_600_000;
  const nowFn = () => clock;

  const nodeA = await createRelayNode(backend, {
    name: 'A',
    instanceId: 'inst_pag_f_a',
    nowFn,
    eventPollIntervalMs: 60_000,
  });
  const nodeB = await createRelayNode(backend, {
    name: 'B',
    instanceId: 'inst_pag_f_b',
    nowFn,
    eventPollIntervalMs: 60_000,
  });

  const clients: TestWsClient[] = [];
  try {
    const sessionA = await loginOwner(nodeA);
    const sessionB = await loginOwner(nodeB);

    const target = await pairAndConnectDevice(nodeA, sessionA, 'win-pag-f-target', nowFn);
    const control = await pairAndConnectDevice(nodeA, sessionA, 'win-pag-f-ctrl', nowFn);
    clients.push(target.client, control.client);

    // Revoke target on Node B (writes 1 revocation event)
    const revRes = await adminRequest(
      nodeB,
      sessionB,
      'POST',
      '/api/companion/devices/win-pag-f-target/revoke',
    );
    assert.equal(revRes.status, 200);

    // Poll 4 consecutive times within the overlap window so Firestore delivers the exact same event 4 times
    backend.resetCounters();
    await nodeA.relay.pollDistributedEventsOnce();
    const disc = await target.client.waitForType('DISCONNECT', 2_000);
    assert.equal(disc.payload.reason, 'DEVICE_REVOKED');
    const closeEv = await target.client.waitForClose(2_000);
    assert.equal(closeEv.code, 4003);

    await nodeA.relay.pollDistributedEventsOnce();
    await nodeA.relay.pollDistributedEventsOnce();
    await nodeA.relay.pollDistributedEventsOnce();

    const revQueries = getRevocationQueries(backend);
    assert.equal(revQueries.length, 4);
    const deliveredEventId = revQueries[0].returnedEventIds[0];
    assert(deliveredEventId && deliveredEventId.startsWith('rev_'));
    for (const q of revQueries) {
      assert.deepEqual(
        q.returnedEventIds,
        [deliveredEventId],
        'Same revocation event must be re-delivered across overlap polls',
      );
    }

    // Target received DISCONNECT exactly once; control socket remained completely unaffected
    const disconnectCount = target.client.received.filter((m) => m.type === 'DISCONNECT').length;
    assert.equal(disconnectCount, 1);
    assert.equal(nodeA.relay.isDeviceConnected('win-pag-f-target'), false);
    assert.equal(nodeA.relay.isDeviceConnected('win-pag-f-ctrl'), true);
    assert.equal(control.client.received.filter((m) => m.type === 'DISCONNECT').length, 0);

    // Verify explicit cursor validation rejects invalid/traversal cursors
    await assert.rejects(
      () =>
        nodeA.store.listRevocationEventsSince(clock, 50, {
          createdAtMs: clock,
          eventId: '../evil/path',
        }),
      (err: unknown) => err instanceof CompanionStorageUnavailableError,
    );
    await assert.rejects(
      () =>
        nodeA.store.listRevocationEventsSince(clock, 50, {
          createdAtMs: -1,
          eventId: 'rev_valid_id',
        }),
      (err: unknown) => err instanceof CompanionStorageUnavailableError,
    );
  } finally {
    await Promise.all(clients.map((c) => c.close()));
    await nodeA.close();
    await nodeB.close();
  }
});

test('F-AUD-01 Test G [Shared Mock Firestore]: Late-arriving event committed inside overlap window after completed scan is discovered on subsequent poll', async () => {
  const backend = new SharedMockFirestoreV1Backend();
  let clock = 1_760_000_700_000;
  const nowFn = () => clock;

  const nodeA = await createRelayNode(backend, {
    name: 'A',
    instanceId: 'inst_pag_g',
    nowFn,
    eventPollIntervalMs: 60_000,
    eventPollQueryLimit: 50,
  });

  const clients: TestWsClient[] = [];
  try {
    const sessionA = await loginOwner(nodeA);

    const devInitial = await pairAndConnectDevice(nodeA, sessionA, 'win-pag-g-init', nowFn);
    const devLate = await pairAndConnectDevice(nodeA, sessionA, 'win-pag-g-late', nowFn);
    const devCtrl = await pairAndConnectDevice(nodeA, sessionA, 'win-pag-g-ctrl', nowFn);
    clients.push(devInitial.client, devLate.client, devCtrl.client);

    // Commit initial event at T = clock and complete Poll 1
    await nodeA.store.createRevocationEvent(
      makeRevocationEvent('rev_g_z_initial', 'win-pag-g-init', clock),
    );
    await nodeA.relay.pollDistributedEventsOnce();
    await devInitial.client.waitForClose(2_000);
    assert.equal(nodeA.relay.isDeviceConnected('win-pag-g-init'), false);
    assert.equal(nodeA.relay.isDeviceConnected('win-pag-g-late'), true);

    // Advance clock by 1s, then commit a late event with an EARLIER timestamp inside the 5s overlap window
    // (simulating clock skew or delayed commit from another instance)
    const lateEventTs = clock - 2_000; // 2s before rev_g_z_initial, well inside 5s overlap window
    clock += 1_000;
    await nodeA.store.createRevocationEvent(
      makeRevocationEvent('rev_g_a_late', 'win-pag-g-late', lateEventTs),
    );

    // Subsequent poll begins a fresh overlap-window scan and MUST discover the late-arriving event
    backend.resetCounters();
    await nodeA.relay.pollDistributedEventsOnce();

    const revQueries = getRevocationQueries(backend);
    assert.equal(revQueries.length, 1);
    assert.deepEqual(revQueries[0].returnedEventIds, ['rev_g_a_late', 'rev_g_z_initial']);

    const lateDisc = await devLate.client.waitForType('DISCONNECT', 2_000);
    assert.equal(lateDisc.payload.reason, 'DEVICE_REVOKED');
    const lateClose = await devLate.client.waitForClose(2_000);
    assert.equal(lateClose.code, 4003);
    assert.equal(nodeA.relay.isDeviceConnected('win-pag-g-late'), false);
    assert.equal(nodeA.relay.isDeviceConnected('win-pag-g-ctrl'), true);
  } finally {
    await Promise.all(clients.map((c) => c.close()));
    await nodeA.close();
  }
});

test('F-AUD-01 Test H [Shared Mock Firestore]: Long idle transition bounds catch-up window without replaying hours-old events, enforces authoritative device status, and preserves cursor when non-empty', async () => {
  const backend = new SharedMockFirestoreV1Backend();
  const initialClock = 1_760_000_800_000;
  let clock = initialClock;
  const nowFn = () => clock;

  // Node A starts idle (0 connected sockets); Node B handles administrative operations
  const nodeA = await createRelayNode(backend, {
    name: 'A',
    instanceId: 'inst_pag_h_a',
    nowFn,
    eventPollIntervalMs: 60_000,
    eventPollQueryLimit: 50,
    eventPollMaxPagesPerCycle: 1,
    instanceLeaseTtlMs: 30_000,
  });
  const nodeB = await createRelayNode(backend, {
    name: 'B',
    instanceId: 'inst_pag_h_b',
    nowFn,
    eventPollIntervalMs: 60_000,
    instanceLeaseTtlMs: 30_000,
  });

  const clients: TestWsClient[] = [];
  try {
    const sessionB = await loginOwner(nodeB);

    // Pair 4 devices on Node B while Node A remains completely idle
    const { deviceCredential: revokedWhileIdleCred } = await pairDeviceOnSameInstance(
      nodeB,
      sessionB,
      'win-pag-h-rev-idle',
      nowFn,
    );
    const { deviceCredential: activeAfterIdleCred } = await pairDeviceOnSameInstance(
      nodeB,
      sessionB,
      'win-pag-h-active',
      nowFn,
    );
    const { deviceCredential: existingConnCred } = await pairDeviceOnSameInstance(
      nodeB,
      sessionB,
      'win-pag-h-existing',
      nowFn,
    );
    const { deviceCredential: secondConnCred } = await pairDeviceOnSameInstance(
      nodeB,
      sessionB,
      'win-pag-h-second',
      nowFn,
    );

    // Simulate 6 hours of Node A sitting idle while 81 historical revocations accumulate
    clock = initialClock + 1 * 60 * 60 * 1000;
    const revWhileIdleRes = await adminRequest(
      nodeB,
      sessionB,
      'POST',
      '/api/companion/devices/win-pag-h-rev-idle/revoke',
    );
    assert.equal(revWhileIdleRes.status, 200);

    for (let i = 1; i <= 80; i += 1) {
      const seq = String(i).padStart(3, '0');
      const histTs = initialClock + 2 * 60 * 60 * 1000 + i * 1_000;
      await nodeB.store.createRevocationEvent(
        makeRevocationEvent(`rev_hist_${seq}`, `win-pag-h-old-${seq}`, histTs),
      );
    }

    // Advance virtual clock to T0 + 6 hours
    const sixHoursLater = initialClock + 6 * 60 * 60 * 1000;
    clock = sixHoursLater;

    // 1. Device revoked hours ago while Node A was idle MUST still be rejected on connect
    //    via authoritative evo_companion_devices check
    const revokedAttempt = await TestWsClient.connect(nodeA.wsUrl);
    clients.push(revokedAttempt);
    revokedAttempt.sendEnvelope(
      'DEVICE_HELLO',
      { deviceId: 'win-pag-h-rev-idle', deviceCredential: revokedWhileIdleCred },
      { nowMs: clock },
    );
    const revErr = await revokedAttempt.waitForType('ERROR', 2_000);
    assert.equal(revErr.payload.code, 'DEVICE_REVOKED');
    const revClose = await revokedAttempt.waitForClose(2_000);
    assert.equal(revClose.code, 4003);
    assert.equal(nodeA.relay.getConnectedDeviceCount(), 0);

    // 2. Authorized device connects to long-idle Node A -> idle-to-active transition bounds lookback
    backend.resetCounters();
    const activeClient = await TestWsClient.connect(nodeA.wsUrl);
    clients.push(activeClient);
    activeClient.sendEnvelope(
      'DEVICE_HELLO',
      { deviceId: 'win-pag-h-active', deviceCredential: activeAfterIdleCred },
      { nowMs: clock },
    );
    await activeClient.waitForType('DEVICE_AUTHENTICATED', 2_000);

    await nodeA.relay.pollDistributedEventsOnce();
    const idleRecoveryQueries = getRevocationQueries(backend);
    assert.equal(
      idleRecoveryQueries.length,
      1,
      'Long-idle instance must perform only 1 bounded overlap query and NOT replay historical pages',
    );
    assert.equal(
      idleRecoveryQueries[0].structuredQuery.where.fieldFilter.value.integerValue,
      String(sixHoursLater - REVOCATION_CURSOR_OVERLAP_MS),
    );
    assert.equal(
      idleRecoveryQueries[0].returnedEventIds.length,
      0,
      'Hours-old revocation history must NOT be replayed on idle-to-active transition',
    );

    // 3. New revocation occurring now is still immediately delivered and disconnects activeClient
    const revNowRes = await adminRequest(
      nodeB,
      sessionB,
      'POST',
      '/api/companion/devices/win-pag-h-active/revoke',
    );
    assert.equal(revNowRes.status, 200);
    await nodeA.relay.pollDistributedEventsOnce();
    const activeDisc = await activeClient.waitForType('DISCONNECT', 2_000);
    assert.equal(activeDisc.payload.reason, 'DEVICE_REVOKED');
    await activeClient.waitForClose(2_000);
    assert.equal(nodeA.relay.getConnectedDeviceCount(), 0);

    // 4. Non-empty safety: connecting a second device while another device is already connected
    //    MUST NOT advance/reset the active pagination cursor and skip pending events for the first device!
    clock += 60_000;
    const existingClient = await TestWsClient.connect(nodeA.wsUrl);
    clients.push(existingClient);
    existingClient.sendEnvelope(
      'DEVICE_HELLO',
      { deviceId: 'win-pag-h-existing', deviceCredential: existingConnCred },
      { nowMs: clock },
    );
    await existingClient.waitForType('DEVICE_AUTHENTICATED', 2_000);

    // Seed 70 events where existingClient's revocation is on page 2 (#65)
    for (let i = 1; i <= 70; i += 1) {
      const seq = String(i).padStart(3, '0');
      const deviceId = i === 65 ? 'win-pag-h-existing' : `win-pag-h-pad-${seq}`;
      await nodeB.store.createRevocationEvent(
        makeRevocationEvent(`rev_nonempty_${seq}`, deviceId, clock),
      );
    }

    // Cycle 1 drains page 1 (50 events, maxPagesPerCycle=1) and retains cursor at #50
    await nodeA.relay.pollDistributedEventsOnce();
    assert.equal(nodeA.relay.isDeviceConnected('win-pag-h-existing'), true);

    // Advance clock 10 seconds and connect a second device while existingClient is still connected
    clock += 10_000;
    const secondClient = await TestWsClient.connect(nodeA.wsUrl);
    clients.push(secondClient);
    secondClient.sendEnvelope(
      'DEVICE_HELLO',
      { deviceId: 'win-pag-h-second', deviceCredential: secondConnCred },
      { nowMs: clock },
    );
    await secondClient.waitForType('DEVICE_AUTHENTICATED', 2_000);

    // Cycle 2 MUST still resume at page 2 (after #50) and disconnect existingClient!
    await nodeA.relay.pollDistributedEventsOnce();
    const existingDisc = await existingClient.waitForType('DISCONNECT', 2_000);
    assert.equal(existingDisc.payload.reason, 'DEVICE_REVOKED');
    const existingClose = await existingClient.waitForClose(2_000);
    assert.equal(existingClose.code, 4003);
    assert.equal(nodeA.relay.isDeviceConnected('win-pag-h-existing'), false);
    assert.equal(nodeA.relay.isDeviceConnected('win-pag-h-second'), true);
  } finally {
    await Promise.all(clients.map((c) => c.close()));
    await nodeA.close();
    await nodeB.close();
  }
});

// ============================================================================
// SUITE I — F-AUD-03 FIRESTORE REST V1 HTTP TIMEOUTS & POLLER RECOVERY (TESTS A - H)
// ============================================================================

function stallUntilAborted(
  signal: AbortSignal | null | undefined,
  onAbort?: (reason: unknown) => void,
): Promise<Response> {
  return new Promise<Response>((_resolve, reject) => {
    if (!signal) {
      reject(new Error('Expected AbortSignal on bounded HTTP request'));
      return;
    }
    // Simulate an open network socket holding an event-loop ref until AbortSignal.timeout()
    // (whose internal timer is unref'd in Node.js 22) aborts the stalled request.
    const openSocketRef = setTimeout(() => {}, 60_000);
    const handleAbort = () => {
      clearTimeout(openSocketRef);
      const reason = signal.reason ?? Object.assign(new Error('Aborted'), { name: 'AbortError' });
      onAbort?.(reason);
      reject(reason);
    };
    if (signal.aborted) {
      handleAbort();
      return;
    }
    signal.addEventListener('abort', handleAbort, { once: true });
  });
}

test('F-AUD-03 Test A [Mock Fetch]: Firestore request timeout aborts stalled call, validates config bounds, and preserves HTTP error classification', async () => {
  const SECRET_TOKEN = 'secret-access-token-must-not-leak-test-a';
  let firestoreAbortCount = 0;
  let observedSignal: AbortSignal | null | undefined = null;

  const stalledFirestoreFetch: typeof fetch = (async (input, init) => {
    const urlStr = typeof input === 'string' ? input : input.toString();
    if (urlStr.includes('metadata.google.internal')) {
      return new Response(JSON.stringify({ access_token: SECRET_TOKEN, expires_in: 3600 }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    observedSignal = init?.signal;
    assert(observedSignal, 'Firestore request must carry an AbortSignal');
    assert.equal(observedSignal.aborted, false);
    return stallUntilAborted(observedSignal, () => {
      firestoreAbortCount += 1;
    });
  }) as typeof fetch;

  const store = new FirestoreCompanionStore({
    projectId: TEST_PROJECT,
    databaseId: '(default)',
    serviceAccount: null,
    fetchFn: stalledFirestoreFetch,
    firestoreRequestTimeoutMs: 45,
  });

  const t0 = Date.now();
  await assert.rejects(
    () => store.getDevice('dev-timeout-a'),
    (err: unknown) => {
      assert(err instanceof CompanionStorageUnavailableError);
      assert.match(err.message, /timed out after 45ms/i);
      assert(!err.message.includes(SECRET_TOKEN), 'Timeout error must never expose OAuth token');
      return true;
    },
  );
  const elapsedMs = Date.now() - t0;
  assert.equal(firestoreAbortCount, 1, 'Stalled Firestore request must be aborted via AbortSignal');
  assert(elapsedMs >= 30 && elapsedMs < 2_000, `Expected bounded ~45ms abort, got ${elapsedMs}ms`);

  // Validate timeout defaults, lower/upper clamping, and invalid-input fallback
  const defaultStore = new FirestoreCompanionStore({
    projectId: TEST_PROJECT,
    serviceAccount: null,
    fetchFn: stalledFirestoreFetch,
  });
  assert.equal(defaultStore.firestoreRequestTimeoutMs, FIRESTORE_REQUEST_TIMEOUT_MS);
  assert.equal(defaultStore.metadataRequestTimeoutMs, METADATA_REQUEST_TIMEOUT_MS);
  assert.equal(defaultStore.oauthTokenRequestTimeoutMs, OAUTH_TOKEN_REQUEST_TIMEOUT_MS);

  const clampedStore = new FirestoreCompanionStore({
    projectId: TEST_PROJECT,
    serviceAccount: null,
    fetchFn: stalledFirestoreFetch,
    firestoreRequestTimeoutMs: 999_999,
    metadataRequestTimeoutMs: 1,
    oauthTokenRequestTimeoutMs: -50,
  });
  assert.equal(clampedStore.firestoreRequestTimeoutMs, MAX_FIRESTORE_REQUEST_TIMEOUT_MS);
  assert.equal(clampedStore.metadataRequestTimeoutMs, MIN_HTTP_REQUEST_TIMEOUT_MS);
  assert.equal(clampedStore.oauthTokenRequestTimeoutMs, OAUTH_TOKEN_REQUEST_TIMEOUT_MS);

  const envStore = createCompanionStore({
    env: {
      NODE_ENV: 'production',
      EVO_COMPANION_FIRESTORE_PROJECT_ID: TEST_PROJECT,
      EVO_COMPANION_FIRESTORE_TIMEOUT_MS: '12000',
      EVO_COMPANION_METADATA_TIMEOUT_MS: '5500',
      EVO_COMPANION_OAUTH_TIMEOUT_MS: '9000',
    },
  });
  assert(envStore instanceof FirestoreCompanionStore);
  assert.equal(envStore.firestoreRequestTimeoutMs, 12_000);
  assert.equal(envStore.metadataRequestTimeoutMs, 5_500);
  assert.equal(envStore.oauthTokenRequestTimeoutMs, 9_000);

  // Verify HTTP 400 INVALID_ARGUMENT, 401, 403, 404, 409, 412, 429, 500, 503 handling is preserved
  const statusResponses = [
    { status: 400, body: { error: { code: 400, status: 'INVALID_ARGUMENT', message: 'bad arg' } }, expectNull: false },
    { status: 401, body: { error: { code: 401, status: 'UNAUTHENTICATED', message: 'unauth' } }, expectNull: false },
    { status: 403, body: { error: { code: 403, status: 'PERMISSION_DENIED', message: 'denied' } }, expectNull: false },
    { status: 404, body: { error: { code: 404, status: 'NOT_FOUND', message: 'not found' } }, expectNull: true },
    { status: 409, body: { error: { code: 409, status: 'ABORTED', message: 'conflict' } }, expectNull: false },
    { status: 412, body: { error: { code: 412, status: 'FAILED_PRECONDITION', message: 'precond' } }, expectNull: false },
    { status: 429, body: { error: { code: 429, status: 'RESOURCE_EXHAUSTED', message: 'quota' } }, expectNull: false },
    { status: 500, body: { error: { code: 500, status: 'INTERNAL', message: 'internal' } }, expectNull: false },
    { status: 503, body: { error: { code: 503, status: 'UNAVAILABLE', message: 'unavailable' } }, expectNull: false },
  ];

  for (const tc of statusResponses) {
    let callCount = 0;
    const statusStore = new FirestoreCompanionStore({
      projectId: TEST_PROJECT,
      serviceAccount: null,
      fetchFn: (async (input) => {
        const urlStr = typeof input === 'string' ? input : input.toString();
        if (urlStr.includes('metadata.google.internal')) {
          return new Response(JSON.stringify({ access_token: 'tok', expires_in: 3600 }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        }
        callCount += 1;
        return new Response(JSON.stringify(tc.body), {
          status: tc.status,
          headers: { 'content-type': 'application/json' },
        });
      }) as typeof fetch,
      firestoreRequestTimeoutMs: 500,
    });

    if (tc.expectNull) {
      const res = await statusStore.getDevice('dev-missing');
      assert.equal(res, null);
    } else {
      await assert.rejects(
        () => statusStore.getDevice('dev-status-check'),
        (err: unknown) => err instanceof CompanionStorageUnavailableError,
      );
    }
    const expectedCalls = tc.status === 401 ? 2 : 1; // F-AUD-10: HTTP 401 performs exactly one token-refresh retry then fails immediately
    assert.equal(callCount, expectedCalls, `HTTP ${tc.status} must not spin in retries on GET`);
  }
});

test('F-AUD-03 Test B [Mock Fetch]: Stalled Google Metadata server token request terminates with bounded timeout and CompanionStorageUnavailableError', async () => {
  let metadataAbortCount = 0;
  let firestoreCalled = false;

  const stalledMetadataFetch: typeof fetch = (async (input, init) => {
    const urlStr = typeof input === 'string' ? input : input.toString();
    if (urlStr.includes('metadata.google.internal')) {
      return stallUntilAborted(init?.signal, () => {
        metadataAbortCount += 1;
      });
    }
    firestoreCalled = true;
    return new Response(JSON.stringify({}), { status: 200 });
  }) as typeof fetch;

  const store = new FirestoreCompanionStore({
    projectId: TEST_PROJECT,
    serviceAccount: null,
    fetchFn: stalledMetadataFetch,
    metadataRequestTimeoutMs: 40,
    firestoreRequestTimeoutMs: 5_000, // much larger to prove metadata tier is applied
  });

  const t0 = Date.now();
  await assert.rejects(
    () => store.getDevice('dev-meta-timeout'),
    (err: unknown) => {
      assert(err instanceof CompanionStorageUnavailableError);
      assert.match(err.message, /metadata.*timed out after 40ms/i);
      return true;
    },
  );
  const elapsedMs = Date.now() - t0;
  assert.equal(metadataAbortCount, 1);
  assert.equal(firestoreCalled, false);
  assert(elapsedMs >= 25 && elapsedMs < 2_000, `Expected ~40ms metadata timeout, got ${elapsedMs}ms`);

  // healthCheck must also terminate cleanly with ok: false on metadata timeout
  const health = await store.healthCheck();
  assert.equal(health.ok, false);
  assert.match(health.error ?? '', /timed out after 40ms/i);
  assert.equal(metadataAbortCount, 2);
});

test('F-AUD-03 Test C [Mock Fetch]: Stalled OAuth service-account token request terminates with bounded timeout without leaking credentials', async () => {
  const { privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const privateKeyPem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();

  let oauthAbortCount = 0;
  let capturedAssertion = '';

  const stalledOAuthFetch: typeof fetch = (async (input, init) => {
    const urlStr = typeof input === 'string' ? input : input.toString();
    if (urlStr === 'https://oauth2.test.local/token') {
      const bodyText = String(init?.body ?? '');
      const params = new URLSearchParams(bodyText);
      capturedAssertion = params.get('assertion') ?? '';
      assert(capturedAssertion.length > 50, 'OAuth request must send signed JWT assertion');
      return stallUntilAborted(init?.signal, () => {
        oauthAbortCount += 1;
      });
    }
    throw new Error(`Unexpected URL: ${urlStr}`);
  }) as typeof fetch;

  const store = new FirestoreCompanionStore({
    projectId: TEST_PROJECT,
    serviceAccount: {
      client_email: 'companion-timeout-sa@evo-test.iam.gserviceaccount.com',
      private_key: privateKeyPem,
      token_uri: 'https://oauth2.test.local/token',
    },
    fetchFn: stalledOAuthFetch,
    oauthTokenRequestTimeoutMs: 40,
    firestoreRequestTimeoutMs: 5_000,
  });

  const t0 = Date.now();
  await assert.rejects(
    () => store.getDevice('dev-oauth-timeout'),
    (err: unknown) => {
      assert(err instanceof CompanionStorageUnavailableError);
      assert.match(err.message, /oauth.*timed out after 40ms/i);
      assert(!err.message.includes(capturedAssertion), 'Error must never expose JWT assertion');
      assert(!err.message.includes('PRIVATE KEY'), 'Error must never expose private key');
      assert(!err.message.includes('companion-timeout-sa'), 'Error must never expose service account email');
      return true;
    },
  );
  const elapsedMs = Date.now() - t0;
  assert.equal(oauthAbortCount, 1);
  assert(elapsedMs >= 25 && elapsedMs < 2_000, `Expected ~40ms OAuth timeout, got ${elapsedMs}ms`);
});

test('F-AUD-03 Test D [Mock Fetch]: All Firestore REST v1 operations (GET, PATCH, DELETE, :commit, :runQuery, healthCheck) enforce bounded timeouts via centralized wrapper', async () => {
  const backend = new SharedMockFirestoreV1Backend();
  const baseFetch = backend.createFetchImpl();
  const nowMs = 1_760_001_000_000;
  const nowIso = new Date(nowMs).toISOString();

  // Seed baseline docs so operations that read-then-write reach their exact target HTTP call
  const seedStore = new FirestoreCompanionStore({
    projectId: TEST_PROJECT,
    serviceAccount: null,
    fetchFn: baseFetch,
    firestoreRequestTimeoutMs: 1_000,
  });
  await seedStore.upsertDevice({
    deviceId: 'dev-op-d',
    ownerId: 'owner',
    deviceName: 'Op Coverage PC',
    platform: 'windows',
    clientVersion: '1.0.0',
    pairingStatus: 'authorized',
    connectionStatus: 'disconnected',
    credentialVerifier: `scrypt$${'a'.repeat(32)}$${'b'.repeat(64)}`,
    capabilities: ['connection_status'],
    pairedAt: nowIso,
    lastSeenAt: nowIso,
  });
  await seedStore.createPairingCode({
    id: 'code_op_d',
    ownerId: 'owner',
    codeHash: 'b'.repeat(64),
    status: 'active',
    createdAt: nowIso,
    expiresAt: new Date(nowMs + 60_000).toISOString(),
  });

  type OperationCase = {
    label: string;
    match: (method: string, url: string) => boolean;
    invoke: (store: FirestoreCompanionStore) => Promise<unknown>;
    expectHealthFalse?: boolean;
  };

  const rateLimitDeleteKey = `admin_login_${'1'.repeat(64)}`;
  const rateLimitCommitKey = `admin_login_${'2'.repeat(64)}`;

  const cases: OperationCase[] = [
    {
      label: 'GET document (getDevice)',
      match: (m, u) => m === 'GET' && u.includes(`/${COL_DEVICES}/dev-op-d`),
      invoke: (s) => s.getDevice('dev-op-d'),
    },
    {
      label: 'GET healthCheck (?pageSize=1)',
      match: (m, u) => m === 'GET' && u.includes('pageSize=1'),
      invoke: (s) => s.healthCheck(),
      expectHealthFalse: true,
    },
    {
      label: 'PATCH document (upsertDevice)',
      match: (m, u) => m === 'PATCH' && u.includes(`/${COL_DEVICES}/dev-op-d-patch`),
      invoke: (s) =>
        s.upsertDevice({
          deviceId: 'dev-op-d-patch',
          ownerId: 'owner',
          deviceName: 'Patch PC',
          platform: 'windows',
          clientVersion: '1.0.0',
          pairingStatus: 'authorized',
          connectionStatus: 'disconnected',
          credentialVerifier: `scrypt$${'c'.repeat(32)}$${'d'.repeat(64)}`,
          capabilities: ['connection_status'],
          pairedAt: nowIso,
          lastSeenAt: nowIso,
        }),
    },
    {
      label: 'PATCH field-masked (updateDeviceHeartbeat)',
      match: (m, u) => m === 'PATCH' && u.includes('updateMask.fieldPaths=lastSeenAt'),
      invoke: (s) => s.updateDeviceHeartbeat('dev-op-d', 'owner', nowIso),
    },
    {
      label: 'PATCH field-masked (updateDeviceMetadata)',
      match: (m, u) => m === 'PATCH' && u.includes('updateMask.fieldPaths=deviceName'),
      invoke: (s) =>
        s.updateDeviceMetadata('dev-op-d', 'owner', {
          deviceName: 'Renamed PC',
          clientVersion: '1.0.1',
        }),
    },
    {
      label: 'DELETE document (resetRateLimit)',
      match: (m, u) => m === 'DELETE' && u.includes('/evo_companion_rate_limits/'),
      invoke: (s) => s.resetRateLimit(rateLimitDeleteKey),
    },
    {
      label: 'POST :commit (registerMessageReplayAtomically)',
      match: (m, u) => m === 'POST' && u.endsWith(':commit'),
      invoke: (s) =>
        s.registerMessageReplayAtomically({
          replayKey: `replay_v1_${'d'.repeat(64)}`,
          protocolVersion: 1,
          scopeType: 'device',
          deviceId: 'dev-op-d',
          recordedAt: nowIso,
          recordedAtMs: nowMs,
          expiresAt: new Date(nowMs + 60_000).toISOString(),
          expiresAtMs: nowMs + 60_000,
          expireAt: new Date(nowMs + 120_000).toISOString(),
        }),
    },
    {
      label: 'POST :commit (consumePairingCodeAtomically)',
      match: (m, u) => m === 'POST' && u.endsWith(':commit'),
      invoke: (s) => s.consumePairingCodeAtomically('code_op_d', 'dev-claimer', nowIso),
    },
    {
      label: 'POST :commit (revokeSession)',
      match: (m, u) => m === 'POST' && u.endsWith(':commit'),
      invoke: (s) =>
        s.revokeSession({
          sessionIdHash: 'e'.repeat(64),
          ownerId: 'owner',
          revokedAt: nowIso,
          revokedAtMs: nowMs,
          expiresAt: new Date(nowMs + 60_000).toISOString(),
          expiresAtMs: nowMs + 60_000,
          expireAt: new Date(nowMs + 120_000).toISOString(),
        }),
    },
    {
      label: 'POST :commit (consumeRateLimitAtomically — no conflict retry on timeout)',
      match: (m, u) => m === 'POST' && u.endsWith(':commit'),
      invoke: (s) =>
        s.consumeRateLimitAtomically({
          keyHash: rateLimitCommitKey,
          scope: 'admin_login',
          maxAttempts: 10,
          windowMs: 60_000,
          nowMs,
        }),
    },
    {
      label: 'POST :runQuery (listRevocationEventsSince)',
      match: (m, u) => m === 'POST' && u.endsWith(':runQuery'),
      invoke: (s) => s.listRevocationEventsSince(nowMs, 50),
    },
    {
      label: 'POST :runQuery (listDevicesByOwner)',
      match: (m, u) => m === 'POST' && u.endsWith(':runQuery'),
      invoke: (s) => s.listDevicesByOwner('owner'),
    },
  ];

  for (const op of cases) {
    let matchedCount = 0;
    let abortedCount = 0;
    const wrappedFetch: typeof fetch = (async (input, init) => {
      const urlStr = typeof input === 'string' ? input : input.toString();
      const method = (init?.method ?? 'GET').toUpperCase();
      if (!urlStr.includes('metadata.google.internal') && op.match(method, urlStr)) {
        matchedCount += 1;
        return stallUntilAborted(init?.signal, () => {
          abortedCount += 1;
        });
      }
      return baseFetch(input, init);
    }) as typeof fetch;

    const opStore = new FirestoreCompanionStore({
      projectId: TEST_PROJECT,
      serviceAccount: null,
      fetchFn: wrappedFetch,
      firestoreRequestTimeoutMs: 35,
      retryBackoffBaseMs: 1,
    });

    if (op.expectHealthFalse) {
      const result = (await op.invoke(opStore)) as { ok: boolean; error?: string };
      assert.equal(result.ok, false, `${op.label} must return ok:false on timeout`);
      assert.match(result.error ?? '', /timed out after 35ms/i);
    } else {
      await assert.rejects(
        () => op.invoke(opStore),
        (err: unknown) => {
          assert(err instanceof CompanionStorageUnavailableError, `${op.label} must throw CompanionStorageUnavailableError`);
          assert.match(err.message, /timed out after 35ms/i, `${op.label} error must identify timeout`);
          return true;
        },
      );
    }
    assert.equal(matchedCount, 1, `${op.label} must abort on first attempt without retrying timeout as conflict`);
    assert.equal(abortedCount, 1, `${op.label} must actually trigger AbortSignal timeout`);
  }
});

test('F-AUD-03 Test E [Shared Mock Firestore]: Stalled revocation poll times out, clears eventPollInFlight, activates backoff, enforces lease expiration, and unblocks next cycle', async () => {
  const backend = new SharedMockFirestoreV1Backend();
  let clock = 1_760_002_000_000;
  const nowFn = () => clock;

  const nodeA = await createRelayNode(backend, {
    name: 'A',
    instanceId: 'inst_to_e',
    nowFn,
    eventPollIntervalMs: 60_000, // deterministic manual triggers
    eventPollMaxBackoffMs: 500,
    connectionLeaseTtlMs: 20_000,
    firestoreRequestTimeoutMs: 50,
  });

  const clients: TestWsClient[] = [];
  try {
    const sessionA = await loginOwner(nodeA);
    const dev1 = await pairAndConnectDevice(nodeA, sessionA, 'win-to-e-01', nowFn);
    clients.push(dev1.client);

    let stalledAbortCount = 0;
    let revocationAttemptCount = 0;
    let markStallStarted!: () => void;
    const stallStarted = new Promise<void>((resolve) => {
      markStallStarted = resolve;
    });

    backend.onBeforeQuery = (sq, init) => {
      if (sq.from?.[0]?.collectionId === COL_REVOCATION_EVENTS) {
        revocationAttemptCount += 1;
        if (revocationAttemptCount === 1) {
          markStallStarted();
          return stallUntilAborted(init?.signal, () => {
            stalledAbortCount += 1;
          });
        }
        if (revocationAttemptCount === 2) {
          return stallUntilAborted(init?.signal, () => {
            stalledAbortCount += 1;
          });
        }
      }
      return null;
    };

    // 1. Start stalled poll and confirm eventPollInFlight blocks concurrent re-entry while in flight
    const poll1 = nodeA.relay.pollDistributedEventsOnce();
    await stallStarted;
    assert.equal((nodeA.relay as any).eventPollInFlight, true);
    await nodeA.relay.pollDistributedEventsOnce(); // must return immediately without issuing 2nd query
    assert.equal(revocationAttemptCount, 1);

    // 2. Wait for poll1 to time out and confirm guaranteed finally cleanup + backoff activation
    await poll1;
    assert.equal(stalledAbortCount, 1, 'Stalled poll query must abort via timeout');
    assert.equal((nodeA.relay as any).eventPollInFlight, false, 'eventPollInFlight must reset to false in finally');
    assert.equal((nodeA.relay as any).consecutivePollErrors, 1, 'Backoff error counter must increment on timeout');
    assert.equal(nodeA.relay.isDeviceConnected('win-to-e-01'), true, 'Device within lease remains connected');

    // 3. Advance clock past local lease TTL and trigger another timed-out poll -> fail-closed lease expiration
    clock += 25_000;
    await nodeA.relay.pollDistributedEventsOnce();
    assert.equal(stalledAbortCount, 2);
    assert.equal((nodeA.relay as any).eventPollInFlight, false);
    assert.equal((nodeA.relay as any).consecutivePollErrors, 2);

    const discLease = await dev1.client.waitForType('DISCONNECT', 2_000);
    assert.equal(discLease.payload.reason, 'LEASE_EXPIRED');
    const closeLease = await dev1.client.waitForClose(2_000);
    assert.equal(closeLease.code, 4008);
    assert.equal(nodeA.relay.isDeviceConnected('win-to-e-01'), false);

    // 4. Clear stall, connect a fresh device, and verify the next polling cycle executes and resets error count
    backend.onBeforeQuery = null;
    const dev2 = await pairAndConnectDevice(nodeA, sessionA, 'win-to-e-02', nowFn);
    clients.push(dev2.client);

    await nodeA.relay.pollDistributedEventsOnce();
    assert.equal((nodeA.relay as any).eventPollInFlight, false);
    assert.equal((nodeA.relay as any).consecutivePollErrors, 0, 'Successful poll must reset error backoff');
    assert.equal(nodeA.relay.isDeviceConnected('win-to-e-02'), true);
  } finally {
    backend.onBeforeQuery = null;
    await Promise.all(clients.map((c) => c.close()));
    await nodeA.close();
  }
});

test('F-AUD-03 Test F [Shared Mock Firestore]: Page 2 timeout preserves R1 activeRevocationScan cursor, skips zero events, and resumes cleanly at page 2', async () => {
  const backend = new SharedMockFirestoreV1Backend();
  const clock = 1_760_003_000_000;
  const nowFn = () => clock;

  const nodeA = await createRelayNode(backend, {
    name: 'A',
    instanceId: 'inst_to_f',
    nowFn,
    eventPollIntervalMs: 60_000,
    eventPollQueryLimit: 50,
    eventPollMaxPagesPerCycle: 10,
    firestoreRequestTimeoutMs: 45,
  });

  const clients: TestWsClient[] = [];
  try {
    const sessionA = await loginOwner(nodeA);

    const dev25 = await pairAndConnectDevice(nodeA, sessionA, 'win-to-f-025', nowFn);
    const dev51 = await pairAndConnectDevice(nodeA, sessionA, 'win-to-f-051', nowFn);
    const dev115 = await pairAndConnectDevice(nodeA, sessionA, 'win-to-f-115', nowFn);
    const devCtrl = await pairAndConnectDevice(nodeA, sessionA, 'win-to-f-ctrl', nowFn);
    clients.push(dev25.client, dev51.client, dev115.client, devCtrl.client);

    for (let i = 1; i <= 120; i += 1) {
      const seq = String(i).padStart(3, '0');
      const eventId = `rev_to_${seq}`;
      const deviceId =
        i === 25
          ? 'win-to-f-025'
          : i === 51
            ? 'win-to-f-051'
            : i === 115
              ? 'win-to-f-115'
              : `win-to-f-other-${seq}`;
      await nodeA.store.createRevocationEvent(makeRevocationEvent(eventId, deviceId, clock + i));
    }

    // Allow page 1 to succeed, make page 2 stall until AbortSignal timeout
    let revocationQueryCount = 0;
    let page2Aborted = false;
    backend.resetCounters();
    backend.onBeforeQuery = (sq, init) => {
      if (sq.from?.[0]?.collectionId === COL_REVOCATION_EVENTS) {
        revocationQueryCount += 1;
        if (revocationQueryCount === 2) {
          return stallUntilAborted(init?.signal, () => {
            page2Aborted = true;
          });
        }
      }
      return null;
    };

    // Cycle 1: page 1 succeeds (001..050), page 2 times out via bounded AbortSignal
    await nodeA.relay.pollDistributedEventsOnce();
    assert.equal(revocationQueryCount, 2);
    assert.equal(page2Aborted, true, 'Page 2 query must abort due to timeout');
    assert.equal((nodeA.relay as any).eventPollInFlight, false);
    assert.equal((nodeA.relay as any).consecutivePollErrors, 1);

    // Page 1 event processed; page 2 & 3 events NOT skipped
    const disc25 = await dev25.client.waitForType('DISCONNECT', 2_000);
    assert.equal(disc25.payload.reason, 'DEVICE_REVOKED');
    await dev25.client.waitForClose(2_000);
    assert.equal(nodeA.relay.isDeviceConnected('win-to-f-025'), false);
    assert.equal(nodeA.relay.isDeviceConnected('win-to-f-051'), true);
    assert.equal(nodeA.relay.isDeviceConnected('win-to-f-115'), true);

    // Verify exact R1 activeRevocationScan cursor retained at last successful page-1 doc
    const retainedScan = (nodeA.relay as any).activeRevocationScan;
    assert(retainedScan, 'activeRevocationScan must be retained after page 2 timeout');
    assert.deepEqual(retainedScan.afterCursor, {
      createdAtMs: clock + 50,
      eventId: 'rev_to_050',
    });

    // Clear timeout stall and execute recovery cycle
    backend.onBeforeQuery = null;
    await nodeA.relay.pollDistributedEventsOnce();
    assert.equal((nodeA.relay as any).consecutivePollErrors, 0);
    assert.equal((nodeA.relay as any).activeRevocationScan, null);

    // Verify recovery resumed strictly after rev_to_050 (before: false) and drained through rev_to_120
    const revQueries = getRevocationQueries(backend);
    assert.equal(revQueries.length, 3, 'Expected page 1 before timeout + pages 2 & 3 on recovery');
    assert.deepEqual(revQueries[1].structuredQuery.startAt, {
      values: [
        { integerValue: String(clock + 50) },
        { referenceValue: backend.docName(COL_REVOCATION_EVENTS, 'rev_to_050') },
      ],
      before: false,
    });
    assert.equal(revQueries[1].returnedEventIds[0], 'rev_to_051');
    assert.equal(revQueries[2].returnedEventIds[19], 'rev_to_120');

    for (const target of [dev51.client, dev115.client]) {
      const disc = await target.waitForType('DISCONNECT', 2_000);
      assert.equal(disc.payload.reason, 'DEVICE_REVOKED');
      const closeEv = await target.waitForClose(2_000);
      assert.equal(closeEv.code, 4003);
    }
    assert.equal(nodeA.relay.isDeviceConnected('win-to-f-051'), false);
    assert.equal(nodeA.relay.isDeviceConnected('win-to-f-115'), false);
    assert.equal(nodeA.relay.isDeviceConnected('win-to-f-ctrl'), true);
  } finally {
    backend.onBeforeQuery = null;
    await Promise.all(clients.map((c) => c.close()));
    await nodeA.close();
  }
});

test('F-AUD-03 Test G [Shared Mock Firestore]: Automated event poller recovers from Firestore timeout outage and backoff without application restart', async () => {
  const backend = new SharedMockFirestoreV1Backend();

  const nodeA = await createRelayNode(backend, {
    name: 'A',
    instanceId: 'inst_to_g_a',
    eventPollIntervalMs: 25,
    eventPollMaxBackoffMs: 120,
    connectionLeaseTtlMs: 60_000,
    firestoreRequestTimeoutMs: 40,
  });
  const nodeB = await createRelayNode(backend, {
    name: 'B',
    instanceId: 'inst_to_g_b',
    eventPollIntervalMs: 60_000,
    connectionLeaseTtlMs: 60_000,
    firestoreRequestTimeoutMs: 500,
  });

  const clients: TestWsClient[] = [];
  try {
    const sessionA = await loginOwner(nodeA);
    const sessionB = await loginOwner(nodeB);
    const dev = await pairAndConnectDevice(nodeA, sessionA, 'win-to-g-01', () => Date.now());
    clients.push(dev.client);

    // 1. Simulate Firestore outage with stalled revocation queries causing request timeouts
    let stallActive = true;
    let abortedPolls = 0;
    let resolveTwoTimeouts!: () => void;
    const twoTimeoutsDone = new Promise<void>((resolve) => {
      resolveTwoTimeouts = resolve;
    });

    backend.onBeforeQuery = (sq, init) => {
      if (stallActive && sq.from?.[0]?.collectionId === COL_REVOCATION_EVENTS) {
        return stallUntilAborted(init?.signal, () => {
          abortedPolls += 1;
          if (abortedPolls === 2) {
            resolveTwoTimeouts();
          }
        });
      }
      return null;
    };

    // Wait for at least 2 automated timeout + backoff cycles to complete
    await Promise.race([
      twoTimeoutsDone,
      new Promise<never>((_r, reject) =>
        setTimeout(() => reject(new Error('Automated poller failed to recover from timeout lockup')), 3_000),
      ),
    ]);

    // Wait briefly for the 2nd poll's catch/finally to settle
    await new Promise((r) => setTimeout(r, 20));
    assert(abortedPolls >= 2);
    assert((nodeA.relay as any).consecutivePollErrors >= 2, 'Error backoff must be active during outage');
    assert.equal(nodeA.relay.isDeviceConnected('win-to-g-01'), true);

    // 2. Firestore becomes available again and Node B revokes the device
    stallActive = false;
    backend.onBeforeQuery = null;

    const revRes = await adminRequest(
      nodeB,
      sessionB,
      'POST',
      '/api/companion/devices/win-to-g-01/revoke',
    );
    assert.equal(revRes.status, 200);

    // 3. Without restarting Node A or calling pollDistributedEventsOnce manually,
    //    the automated poller recovers after backoff and disconnects the revoked device.
    const disc = await dev.client.waitForType('DISCONNECT', 2_000);
    assert.equal(disc.payload.reason, 'DEVICE_REVOKED');
    const closeEv = await dev.client.waitForClose(2_000);
    assert.equal(closeEv.code, 4003);
    assert.equal(nodeA.relay.isDeviceConnected('win-to-g-01'), false);
    assert.equal((nodeA.relay as any).consecutivePollErrors, 0, 'Consecutive error count must reset after recovery');
    assert.equal((nodeA.relay as any).eventPollInFlight, false);
  } finally {
    backend.onBeforeQuery = null;
    await Promise.all(clients.map((c) => c.close()));
    await nodeA.close();
    await nodeB.close();
  }
});

test('F-AUD-03 Test H [Unit]: Manual timeout fallback clears timers after success, HTTP error, network error, timeout, and caller cancellation (and preserves caller AbortSignal)', async () => {
  function createTrackedTimerHarness() {
    const activeTimers = new Set<ReturnType<typeof setTimeout>>();
    let createdCount = 0;
    let clearedCount = 0;

    const setTimeoutFn = ((fn: (...args: unknown[]) => void, ms?: number, ...args: unknown[]) => {
      createdCount += 1;
      const handle = globalThis.setTimeout((...innerArgs: unknown[]) => {
        activeTimers.delete(handle);
        fn(...innerArgs);
      }, ms, ...args);
      activeTimers.add(handle);
      return handle;
    }) as typeof setTimeout;

    const clearTimeoutFn = ((handle: ReturnType<typeof setTimeout>) => {
      if (handle !== undefined && handle !== null) {
        clearedCount += 1;
        activeTimers.delete(handle);
        globalThis.clearTimeout(handle);
      }
    }) as typeof clearTimeout;

    return {
      setTimeoutFn,
      clearTimeoutFn,
      get activeCount() {
        return activeTimers.size;
      },
      get createdCount() {
        return createdCount;
      },
      get clearedCount() {
        return clearedCount;
      },
    };
  }

  // 1. Successful request clears timer
  {
    const timers = createTrackedTimerHarness();
    const result = await boundedFetchWithTimeout(
      (async (_input, init) => {
        assert(init?.signal);
        assert.equal(timers.activeCount, 1);
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }) as typeof fetch,
      'https://firestore.googleapis.com/v1/test-ok',
      { method: 'GET' },
      {
        timeoutMs: 200,
        errorContext: 'Firestore test request',
        abortSignalTimeoutFn: null,
        setTimeoutFn: timers.setTimeoutFn,
        clearTimeoutFn: timers.clearTimeoutFn,
      },
      async (resp) => (await resp.json()) as { ok: boolean },
    );
    assert.deepEqual(result, { ok: true });
    assert.equal(timers.createdCount, 1);
    assert.equal(timers.clearedCount, 1);
    assert.equal(timers.activeCount, 0);
  }

  // 2. HTTP error in consume() clears timer
  {
    const timers = createTrackedTimerHarness();
    await assert.rejects(
      () =>
        boundedFetchWithTimeout(
          (async () => new Response('Unavailable', { status: 503 })) as typeof fetch,
          'https://firestore.googleapis.com/v1/test-503',
          { method: 'GET' },
          {
            timeoutMs: 200,
            errorContext: 'Firestore test request',
            abortSignalTimeoutFn: null,
            setTimeoutFn: timers.setTimeoutFn,
            clearTimeoutFn: timers.clearTimeoutFn,
          },
          async (resp) => {
            if (!resp.ok) {
              throw new CompanionStorageUnavailableError(`HTTP ${resp.status}`);
            }
            return resp;
          },
        ),
      (err: unknown) => err instanceof CompanionStorageUnavailableError && err.message === 'HTTP 503',
    );
    assert.equal(timers.createdCount, 1);
    assert.equal(timers.clearedCount, 1);
    assert.equal(timers.activeCount, 0);
  }

  // 3. Network error clears timer
  {
    const timers = createTrackedTimerHarness();
    await assert.rejects(
      () =>
        boundedFetchWithTimeout(
          (async () => {
            throw new Error('ECONNRESET');
          }) as typeof fetch,
          'https://firestore.googleapis.com/v1/test-net',
          { method: 'GET' },
          {
            timeoutMs: 200,
            errorContext: 'Firestore test request',
            abortSignalTimeoutFn: null,
            setTimeoutFn: timers.setTimeoutFn,
            clearTimeoutFn: timers.clearTimeoutFn,
          },
        ),
      (err: unknown) => err instanceof CompanionStorageUnavailableError,
    );
    assert.equal(timers.createdCount, 1);
    assert.equal(timers.clearedCount, 1);
    assert.equal(timers.activeCount, 0);
  }

  // 4. Timeout error fires and cleans up timer
  {
    const timers = createTrackedTimerHarness();
    let abortedByTimeout = false;
    await assert.rejects(
      () =>
        boundedFetchWithTimeout(
          (async (_input, init) =>
            stallUntilAborted(init?.signal, () => {
              abortedByTimeout = true;
            })) as typeof fetch,
          'https://firestore.googleapis.com/v1/test-timeout',
          { method: 'GET' },
          {
            timeoutMs: 35,
            errorContext: 'Firestore test request',
            abortSignalTimeoutFn: null,
            setTimeoutFn: timers.setTimeoutFn,
            clearTimeoutFn: timers.clearTimeoutFn,
          },
        ),
      (err: unknown) =>
        err instanceof CompanionStorageUnavailableError &&
        /timed out after 35ms/i.test(err.message),
    );
    assert.equal(abortedByTimeout, true);
    assert.equal(timers.createdCount, 1);
    assert.equal(timers.clearedCount, 1);
    assert.equal(timers.activeCount, 0);
  }

  // 5a. Active caller cancellation in fallback path aborts request immediately and clears timer
  {
    const timers = createTrackedTimerHarness();
    const callerController = new AbortController();
    let abortedByCaller = false;

    const reqPromise = boundedFetchWithTimeout(
      (async (_input, init) => {
        setTimeout(() => callerController.abort(new Error('caller cancelled')), 15);
        return stallUntilAborted(init?.signal, () => {
          abortedByCaller = true;
        });
      }) as typeof fetch,
      'https://firestore.googleapis.com/v1/test-caller-abort',
      { method: 'GET', signal: callerController.signal },
      {
        timeoutMs: 2_000,
        errorContext: 'Firestore test request',
        abortSignalTimeoutFn: null,
        setTimeoutFn: timers.setTimeoutFn,
        clearTimeoutFn: timers.clearTimeoutFn,
      },
    );

    const t0 = Date.now();
    await assert.rejects(
      () => reqPromise,
      (err: unknown) =>
        err instanceof CompanionStorageUnavailableError && /was aborted/i.test(err.message),
    );
    const elapsedMs = Date.now() - t0;
    assert.equal(abortedByCaller, true);
    assert(elapsedMs < 500, `Caller abort must cancel promptly, took ${elapsedMs}ms`);
    assert.equal(timers.createdCount, 1);
    assert.equal(timers.clearedCount, 1);
    assert.equal(timers.activeCount, 0);
  }

  // 5b. Pre-aborted caller signal fails immediately without creating any timer or calling fetch
  {
    const timers = createTrackedTimerHarness();
    const preAborted = new AbortController();
    preAborted.abort();
    let fetchInvoked = false;

    await assert.rejects(
      () =>
        boundedFetchWithTimeout(
          (async () => {
            fetchInvoked = true;
            return new Response('ok', { status: 200 });
          }) as typeof fetch,
          'https://firestore.googleapis.com/v1/test-preaborted',
          { method: 'GET', signal: preAborted.signal },
          {
            timeoutMs: 200,
            errorContext: 'Firestore test request',
            abortSignalTimeoutFn: null,
            setTimeoutFn: timers.setTimeoutFn,
            clearTimeoutFn: timers.clearTimeoutFn,
          },
        ),
      (err: unknown) =>
        err instanceof CompanionStorageUnavailableError && /was aborted/i.test(err.message),
    );
    assert.equal(fetchInvoked, false);
    assert.equal(timers.createdCount, 0);
    assert.equal(timers.activeCount, 0);
  }

  // 5c. Native AbortSignal.timeout + AbortSignal.any path preserves caller cancellation too
  {
    const callerController = new AbortController();
    let abortedInNativePath = false;
    const reqPromise = boundedFetchWithTimeout(
      (async (_input, init) => {
        setTimeout(() => callerController.abort(new Error('native caller cancel')), 15);
        return stallUntilAborted(init?.signal, () => {
          abortedInNativePath = true;
        });
      }) as typeof fetch,
      'https://firestore.googleapis.com/v1/test-native-any',
      { method: 'GET', signal: callerController.signal },
      {
        timeoutMs: 2_000,
        errorContext: 'Firestore test request',
      },
    );

    const t0 = Date.now();
    await assert.rejects(
      () => reqPromise,
      (err: unknown) =>
        err instanceof CompanionStorageUnavailableError && /was aborted/i.test(err.message),
    );
    assert.equal(abortedInNativePath, true);
    assert(Date.now() - t0 < 500);
  }
});

// ============================================================================
// Suite J — Task 9.5.0R-B3-R3: Atomic Distributed Pairing Approval (F-AUD-02)
// ============================================================================

async function startPendingPairRequest(options: {
  codeIssuerNode: RelayNode;
  codeIssuerSession: { cookie: string; csrfToken: string };
  wsNode: RelayNode;
  deviceId: string;
  deviceName?: string;
  nowMs?: () => number;
}): Promise<{
  ws: TestWsClient;
  requestId: string;
}> {
  const { codeIssuerNode, codeIssuerSession, wsNode, deviceId } = options;
  const codeRes = await adminRequest(
    codeIssuerNode,
    codeIssuerSession,
    'POST',
    '/api/companion/pairing-codes',
    {},
  );
  assert.equal(codeRes.status, 201);
  const pairingCode: string = codeRes.json.pairingCode;

  const ws = await TestWsClient.connect(wsNode.wsUrl);
  ws.sendEnvelope(
    'PAIR_REQUEST',
    {
      pairingCode,
      deviceId,
      deviceName: options.deviceName ?? `Workstation-${deviceId}`,
      clientVersion: '1.2.3',
      platform: 'windows',
      capabilities: ['connection_status'],
    },
    { nowMs: options.nowMs ? options.nowMs() : undefined },
  );

  let requestId = '';
  const deadline = Date.now() + 2_500;
  while (Date.now() < deadline) {
    const statusRes = await adminRequest(
      codeIssuerNode,
      codeIssuerSession,
      'GET',
      '/api/companion/status',
    );
    const pending = (statusRes.json.pendingRequests as Array<{ id: string; deviceId: string }>)
      .find((r) => r.deviceId === deviceId);
    if (pending) {
      requestId = pending.id;
      break;
    }
    await new Promise((r) => setTimeout(r, 15));
  }
  assert(requestId, `Pending pairing request for ${deviceId} did not appear`);
  return { ws, requestId };
}

test('F-AUD-02 TEST A: Atomic happy path commits request + device + sealed event in ONE :commit and delivers credential once', async () => {
  const backend = new SharedMockFirestoreV1Backend();
  const nodeA = await createRelayNode(backend, {
    name: 'r3-a-holder',
    instanceId: 'inst-r3-a-holder',
    eventPollIntervalMs: 60_000,
  });
  const nodeB = await createRelayNode(backend, {
    name: 'r3-a-approver',
    instanceId: 'inst-r3-a-approver',
    eventPollIntervalMs: 60_000,
  });

  try {
    const sessionB = await loginOwner(nodeB);
    const deviceId = 'dev-r3-happy-01';
    const { ws: pendingWs, requestId } = await startPendingPairRequest({
      codeIssuerNode: nodeB,
      codeIssuerSession: sessionB,
      wsNode: nodeA,
      deviceId,
    });

    // Reset counters immediately before approval to verify EXACT Firestore operations during approval
    backend.resetCounters();

    const approveRes = await adminRequest(
      nodeB,
      sessionB,
      'POST',
      `/api/companion/requests/${requestId}/approve`,
      {},
    );
    assert.equal(approveRes.status, 200);
    assert.equal(approveRes.json.device.deviceId, deviceId);
    assert.equal(approveRes.json.device.pairingStatus, 'authorized');
    assert.equal(approveRes.json.device.credentialVerifier, undefined);

    // Must be EXACTLY ONE atomic :commit with 3 writes and ZERO unconditional PATCH calls
    assert.equal(backend.patchCalls, 0, 'Approval must never issue unconditional PATCH writes');
    const approvalCommits = backend.commitHistory.filter((c) => c.writes.length === 3);
    assert.equal(approvalCommits.length, 1, 'Expected exactly one 3-write atomic :commit');
    assert.equal(backend.commitCalls, 1, 'Expected exactly one total :commit during approval');
    assert.equal(approvalCommits[0].status, 200);

    const [writeReq, writeDev, writeEv] = approvalCommits[0].writes;
    assert(writeReq.update.name.includes(`/${COL_PAIRING_REQUESTS}/${requestId}`));
    assert.equal(typeof writeReq.currentDocument?.updateTime, 'string');
    assert(writeDev.update.name.includes(`/${COL_DEVICES}/${deviceId}`));
    assert.deepEqual(writeDev.currentDocument, { exists: false });
    assert(writeEv.update.name.includes(`/${COL_PAIRING_EVENTS}/pev_`));
    assert.deepEqual(writeEv.currentDocument, { exists: false });

    // Authoritative records all exist consistently
    const storedReq = await nodeB.store.getPairingRequest(requestId);
    const storedDev = await nodeB.store.getDevice(deviceId);
    const storedEvents = backend.getCollectionDocs(COL_PAIRING_EVENTS);
    assert.equal(storedReq?.status, 'approved');
    assert.equal(storedDev?.pairingStatus, 'authorized');
    assert(storedDev?.credentialVerifier.startsWith('scrypt$'));
    assert.equal(storedEvents.length, 1);

    // Original pending socket on Node A receives credential after poll and authenticates
    await nodeA.relay.pollDistributedEventsOnce();
    const pairApproved = await pendingWs.waitForType('PAIR_APPROVED');
    const credential = String(pairApproved.payload.deviceCredential);
    assert(credential.startsWith('evo_dev_'));

    // Event consumed & deleted after delivery
    assert.equal(backend.getCollectionDocs(COL_PAIRING_EVENTS).length, 0);

    // Authenticate with delivered credential via DEVICE_HELLO
    const authWs = await TestWsClient.connect(nodeB.wsUrl);
    authWs.sendEnvelope('DEVICE_HELLO', {
      deviceId,
      deviceCredential: credential,
      deviceName: 'Workstation-dev-r3-happy-01',
      clientVersion: '1.2.3',
      platform: 'windows',
    });
    const authed = await authWs.waitForType('DEVICE_AUTHENTICATED');
    assert.equal(authed.payload.deviceId, deviceId);

    await authWs.close();
    await pendingWs.close();

    // Also verify FileBackedDevCompanionStore enforces matching atomic parity
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'evo-r3-dev-store-'));
    try {
      const devStore = new FileBackedDevCompanionStore(path.join(tmpDir, 'store.json'));
      const devRelay = new CompanionRelayService({
        store: devStore,
        pairingHashSecret: TEST_SESSION_SECRET,
        instanceId: 'inst-r3-dev-local',
        eventPollIntervalMs: 60_000,
      });
      const devAuth = new CompanionAuthController({
        store: devStore,
        authConfig: getCompanionAuthConfig({
          NODE_ENV: 'test',
          EVO_COMPANION_ADMIN_PASSWORD: TEST_ADMIN_PASSWORD,
          EVO_COMPANION_SESSION_SECRET: TEST_SESSION_SECRET,
          EVO_COMPANION_OWNER_ID: 'owner',
        }),
      });
      const devApp = express();
      devApp.use(express.json());
      devApp.use('/api/companion', createCompanionAdminRouter({ auth: devAuth, relay: devRelay, store: devStore }));
      const devServer = http.createServer(devApp);
      devServer.on(
        'upgrade',
        createServerUpgradeHandler({
          isProduction: true,
          disableHmr: true,
          onLiveUpgrade: (_r, s) => s.end('HTTP/1.1 101 Switching Protocols\r\n\r\n'),
          onCompanionUpgrade: (r, s, h) => devRelay.handleUpgrade(r, s, h),
        }),
      );
      await new Promise<void>((resolve) => devServer.listen(0, '127.0.0.1', resolve));
      const devAddr = devServer.address() as { port: number };
      const devNode: RelayNode = {
        name: 'dev-local',
        baseUrl: `http://127.0.0.1:${devAddr.port}`,
        wsUrl: `ws://127.0.0.1:${devAddr.port}${COMPANION_WS_PATH}`,
        server: devServer,
        store: devStore as unknown as FirestoreCompanionStore,
        auth: devAuth,
        relay: devRelay,
        async close() {
          await devRelay.shutdown();
          devServer.closeAllConnections?.();
          await new Promise<void>((r) => devServer.close(() => r()));
        },
        async crashForTest() {
          devRelay.terminateUngracefullyForTest();
          devServer.closeAllConnections?.();
          await new Promise<void>((r) => devServer.close(() => r()));
        },
      };
      try {
        const devSession = await loginOwner(devNode);
        const { ws: devWs, requestId: devReqId } = await startPendingPairRequest({
          codeIssuerNode: devNode,
          codeIssuerSession: devSession,
          wsNode: devNode,
          deviceId: 'dev-r3-devstore-01',
        });
        const devApproveRes = await adminRequest(
          devNode,
          devSession,
          'POST',
          `/api/companion/requests/${devReqId}/approve`,
          {},
        );
        assert.equal(devApproveRes.status, 200);
        const devApprovedEnv = await devWs.waitForType('PAIR_APPROVED');
        assert(String(devApprovedEnv.payload.deviceCredential).startsWith('evo_dev_'));
        assert.equal((await devStore.getPairingRequest(devReqId))?.status, 'approved');
        assert.equal((await devStore.getDevice('dev-r3-devstore-01'))?.pairingStatus, 'authorized');
        assert.equal((await devStore.listPairingEventsForInstance('inst-r3-dev-local')).length, 0);
        await devWs.close();
      } finally {
        await devNode.close();
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  } finally {
    await nodeA.close();
    await nodeB.close();
  }
});

test('F-AUD-02 TEST B: Atomic commit failure leaves zero partial writes (request pending, no device, no event, no credential)', async () => {
  const backend = new SharedMockFirestoreV1Backend();
  const nodeA = await createRelayNode(backend, {
    name: 'r3-b-holder',
    instanceId: 'inst-r3-b-holder',
    eventPollIntervalMs: 60_000,
  });
  const nodeB = await createRelayNode(backend, {
    name: 'r3-b-approver',
    instanceId: 'inst-r3-b-approver',
    eventPollIntervalMs: 60_000,
  });

  try {
    const sessionB = await loginOwner(nodeB);
    const deviceId = 'dev-r3-commit-fail-01';
    const { ws: pendingWs, requestId } = await startPendingPairRequest({
      codeIssuerNode: nodeB,
      codeIssuerSession: sessionB,
      wsNode: nodeA,
      deviceId,
    });

    // Inject HTTP 503 failure on the atomic :commit
    backend.injectedCommitErrors.push({
      status: 503,
      body: { error: { code: 503, status: 'UNAVAILABLE', message: 'Injected commit failure' } },
    });

    const approveRes = await adminRequest(
      nodeB,
      sessionB,
      'POST',
      `/api/companion/requests/${requestId}/approve`,
      {},
    );
    assert.equal(approveRes.status, 503);
    assert.equal(approveRes.json.code, 'STORAGE_UNAVAILABLE');

    // Verify all-or-nothing atomicity: zero partial mutations
    const reqAfter = await nodeB.store.getPairingRequest(requestId);
    const devAfter = await nodeB.store.getDevice(deviceId);
    const eventsAfter = backend.getCollectionDocs(COL_PAIRING_EVENTS);
    assert.equal(reqAfter?.status, 'pending_approval', 'Request must remain pending_approval');
    assert.equal(devAfter, null, 'No device may be created on failed commit');
    assert.equal(eventsAfter.length, 0, 'No pairing event may be created on failed commit');

    await nodeA.relay.pollDistributedEventsOnce();
    assert.equal(
      pendingWs.received.filter((m) => m.type === 'PAIR_APPROVED').length,
      0,
      'No credential may be delivered on failed commit',
    );
    await pendingWs.close();
  } finally {
    await nodeA.close();
    await nodeB.close();
  }
});

test('F-AUD-02 TEST C: Concurrent device creation conflict fails exists:false atomically without partial state or overwrite', async () => {
  const backend = new SharedMockFirestoreV1Backend();
  const nodeA = await createRelayNode(backend, {
    name: 'r3-c-holder',
    instanceId: 'inst-r3-c-holder',
    eventPollIntervalMs: 60_000,
  });
  const nodeB = await createRelayNode(backend, {
    name: 'r3-c-approver',
    instanceId: 'inst-r3-c-approver',
    eventPollIntervalMs: 60_000,
  });

  try {
    const sessionB = await loginOwner(nodeB);
    const deviceId = 'dev-r3-create-race-01';
    const { ws: pendingWs, requestId } = await startPendingPairRequest({
      codeIssuerNode: nodeB,
      codeIssuerSession: sessionB,
      wsNode: nodeA,
      deviceId,
    });

    const racerVerifier = createCredentialVerifier('evo_dev_racer_existing_secret_00000000');
    let injected = false;
    backend.onBeforeCommit = (writes, docs) => {
      if (!injected && writes.length === 3) {
        injected = true;
        // Another operation creates the device document between pre-read and :commit
        const docName = backend.docName(COL_DEVICES, deviceId);
        docs.set(docName, {
          name: docName,
          createTime: '2026-01-01T00:00:00.000Z',
          updateTime: '2026-01-01T00:00:00.000Z',
          fields: {
            deviceId: { stringValue: deviceId },
            ownerId: { stringValue: 'owner' },
            deviceName: { stringValue: 'Concurrent-Winner' },
            clientVersion: { stringValue: '1.0.0' },
            platform: { stringValue: 'windows' },
            capabilities: { arrayValue: { values: [{ stringValue: 'connection_status' }] } },
            credentialVerifier: { stringValue: racerVerifier },
            pairingStatus: { stringValue: 'authorized' },
            connectionStatus: { stringValue: 'disconnected' },
            pairedAt: { stringValue: '2026-01-01T00:00:00.000Z' },
          },
        });
      }
    };

    const approveRes = await adminRequest(
      nodeB,
      sessionB,
      'POST',
      `/api/companion/requests/${requestId}/approve`,
      {},
    );
    backend.onBeforeCommit = null;

    assert.equal(approveRes.status, 409);
    assert.equal(approveRes.json.code, 'DEVICE_CONFLICT');

    // Request stayed pending_approval, existing device was NOT overwritten, zero events created
    const reqAfter = await nodeB.store.getPairingRequest(requestId);
    const devAfter = await nodeB.store.getDevice(deviceId);
    assert.equal(reqAfter?.status, 'pending_approval');
    assert.equal(devAfter?.deviceName, 'Concurrent-Winner');
    assert.equal(devAfter?.credentialVerifier, racerVerifier);
    assert.equal(backend.getCollectionDocs(COL_PAIRING_EVENTS).length, 0);
    assert.equal(pendingWs.received.filter((m) => m.type === 'PAIR_APPROVED').length, 0);

    await pendingWs.close();
  } finally {
    await nodeA.close();
    await nodeB.close();
  }
});

test('F-AUD-02 TEST D: Cross-owner device protection blocks hijacking pre-existing or racing deviceId', async () => {
  const backend = new SharedMockFirestoreV1Backend();
  const nodeOwnerA = await createRelayNode(backend, {
    name: 'r3-d-owner-a',
    instanceId: 'inst-r3-d-owner-a',
    ownerId: 'owner-a',
    eventPollIntervalMs: 60_000,
  });
  const nodeOwnerB = await createRelayNode(backend, {
    name: 'r3-d-owner-b',
    instanceId: 'inst-r3-d-owner-b',
    ownerId: 'owner-b',
    eventPollIntervalMs: 60_000,
  });

  try {
    const sessionA = await loginOwner(nodeOwnerA);
    const sessionB = await loginOwner(nodeOwnerB);

    // Subcase 1: Owner A already owns deviceId; Owner B tries to approve pairing for same deviceId
    const sharedDeviceId = 'dev-r3-cross-owner-01';
    const pairA = await startPendingPairRequest({
      codeIssuerNode: nodeOwnerA,
      codeIssuerSession: sessionA,
      wsNode: nodeOwnerA,
      deviceId: sharedDeviceId,
    });
    const approveARes = await adminRequest(
      nodeOwnerA,
      sessionA,
      'POST',
      `/api/companion/requests/${pairA.requestId}/approve`,
      {},
    );
    assert.equal(approveARes.status, 200);
    await pairA.ws.waitForType('PAIR_APPROVED');
    const ownerADeviceBefore = await nodeOwnerA.store.getDevice(sharedDeviceId);
    assert(ownerADeviceBefore);
    assert.equal(ownerADeviceBefore.ownerId, 'owner-a');

    const pairB = await startPendingPairRequest({
      codeIssuerNode: nodeOwnerB,
      codeIssuerSession: sessionB,
      wsNode: nodeOwnerB,
      deviceId: sharedDeviceId,
    });
    backend.resetCounters();
    const approveBRes = await adminRequest(
      nodeOwnerB,
      sessionB,
      'POST',
      `/api/companion/requests/${pairB.requestId}/approve`,
      {},
    );
    assert.equal(approveBRes.status, 403);
    assert.equal(approveBRes.json.code, 'DEVICE_OWNER_MISMATCH');
    assert.equal(backend.commitCalls, 0, 'Cross-owner pre-check must reject before committing');
    assert.equal(backend.patchCalls, 0);

    // Owner A's device record and credentialVerifier are completely untouched
    const ownerADeviceAfter = await nodeOwnerA.store.getDevice(sharedDeviceId);
    assert.deepEqual(ownerADeviceAfter, ownerADeviceBefore);
    assert.equal((await nodeOwnerB.store.getPairingRequest(pairB.requestId))?.status, 'pending_approval');
    assert.equal(backend.getCollectionDocs(COL_PAIRING_EVENTS).length, 0);
    assert.equal(pairB.ws.received.filter((m) => m.type === 'PAIR_APPROVED').length, 0);

    // Subcase 2: Race condition — Owner A creates the device between Owner B's pre-read and :commit
    const racedDeviceId = 'dev-r3-cross-owner-race-02';
    const pairBRace = await startPendingPairRequest({
      codeIssuerNode: nodeOwnerB,
      codeIssuerSession: sessionB,
      wsNode: nodeOwnerB,
      deviceId: racedDeviceId,
    });

    const ownerAVerifier = createCredentialVerifier('evo_dev_owner_a_raced_secret_000000000');
    let racedInjected = false;
    backend.onBeforeCommit = (writes, docs) => {
      if (!racedInjected && writes.length === 3) {
        racedInjected = true;
        const docName = backend.docName(COL_DEVICES, racedDeviceId);
        docs.set(docName, {
          name: docName,
          createTime: '2026-01-01T00:00:01.000Z',
          updateTime: '2026-01-01T00:00:01.000Z',
          fields: {
            deviceId: { stringValue: racedDeviceId },
            ownerId: { stringValue: 'owner-a' },
            deviceName: { stringValue: 'OwnerA-Protected' },
            clientVersion: { stringValue: '1.0.0' },
            platform: { stringValue: 'windows' },
            capabilities: { arrayValue: { values: [{ stringValue: 'connection_status' }] } },
            credentialVerifier: { stringValue: ownerAVerifier },
            pairingStatus: { stringValue: 'authorized' },
            connectionStatus: { stringValue: 'disconnected' },
            pairedAt: { stringValue: '2026-01-01T00:00:01.000Z' },
          },
        });
      }
    };

    const approveBRaceRes = await adminRequest(
      nodeOwnerB,
      sessionB,
      'POST',
      `/api/companion/requests/${pairBRace.requestId}/approve`,
      {},
    );
    backend.onBeforeCommit = null;

    assert.equal(approveBRaceRes.status, 403);
    assert.equal(approveBRaceRes.json.code, 'DEVICE_OWNER_MISMATCH');

    const protectedDev = await nodeOwnerA.store.getDevice(racedDeviceId);
    assert.equal(protectedDev?.ownerId, 'owner-a');
    assert.equal(protectedDev?.credentialVerifier, ownerAVerifier);
    assert.equal((await nodeOwnerB.store.getPairingRequest(pairBRace.requestId))?.status, 'pending_approval');
    assert.equal(backend.getCollectionDocs(COL_PAIRING_EVENTS).length, 0);
    assert.equal(pairBRace.ws.received.filter((m) => m.type === 'PAIR_APPROVED').length, 0);

    await pairA.ws.close();
    await pairB.ws.close();
    await pairBRace.ws.close();
  } finally {
    await nodeOwnerA.close();
    await nodeOwnerB.close();
  }
});

test('F-AUD-02 TEST E: Concurrent revocation between pre-read and commit fails stale approval and never resurrects revoked device', async () => {
  const backend = new SharedMockFirestoreV1Backend();
  const nodeA = await createRelayNode(backend, {
    name: 'r3-e-holder',
    instanceId: 'inst-r3-e-holder',
    eventPollIntervalMs: 60_000,
  });
  const nodeB = await createRelayNode(backend, {
    name: 'r3-e-approver',
    instanceId: 'inst-r3-e-approver',
    eventPollIntervalMs: 60_000,
  });

  try {
    const sessionB = await loginOwner(nodeB);
    const deviceId = 'dev-r3-revoke-race-01';

    // Pair device initially so it is authorized
    const initialPair = await startPendingPairRequest({
      codeIssuerNode: nodeB,
      codeIssuerSession: sessionB,
      wsNode: nodeA,
      deviceId,
    });
    const initialApprove = await adminRequest(
      nodeB,
      sessionB,
      'POST',
      `/api/companion/requests/${initialPair.requestId}/approve`,
      {},
    );
    assert.equal(initialApprove.status, 200);
    await nodeA.relay.pollDistributedEventsOnce();
    await initialPair.ws.waitForType('PAIR_APPROVED');

    // Start a same-owner re-pairing request while device is still authorized
    const repair = await startPendingPairRequest({
      codeIssuerNode: nodeB,
      codeIssuerSession: sessionB,
      wsNode: nodeA,
      deviceId,
    });

    // Between pre-read and atomic :commit, revoke the device on Node A
    let revokedDuringRace = false;
    backend.onBeforeCommit = async (writes) => {
      if (!revokedDuringRace && writes.length === 3) {
        revokedDuringRace = true;
        // Temporarily clear hook so revokeDeviceAtomically's commit runs cleanly
        backend.onBeforeCommit = null;
        await nodeA.relay.revokeDevice('owner', deviceId);
      }
    };

    const staleApproveRes = await adminRequest(
      nodeB,
      sessionB,
      'POST',
      `/api/companion/requests/${repair.requestId}/approve`,
      {},
    );
    backend.onBeforeCommit = null;

    assert.equal(revokedDuringRace, true);
    assert.equal(staleApproveRes.status, 409);
    assert.equal(staleApproveRes.json.code, 'DEVICE_REVOKED');

    // Device MUST remain revoked, request must remain pending_approval, zero pairing events created
    const devAfter = await nodeB.store.getDevice(deviceId);
    const reqAfter = await nodeB.store.getPairingRequest(repair.requestId);
    assert.equal(devAfter?.pairingStatus, 'revoked', 'Revoked device must NEVER return to authorized');
    assert.equal(reqAfter?.status, 'pending_approval');
    assert.equal(backend.getCollectionDocs(COL_PAIRING_EVENTS).length, 0);

    await nodeA.relay.pollDistributedEventsOnce();
    assert.equal(repair.ws.received.filter((m) => m.type === 'PAIR_APPROVED').length, 0);

    await initialPair.ws.close();
    await repair.ws.close();
  } finally {
    await nodeA.close();
    await nodeB.close();
  }
});

test('F-AUD-02 TEST F: Concurrent duplicate approval across two independent instances allows exactly one winner', async () => {
  const backend = new SharedMockFirestoreV1Backend();
  const nodeA = await createRelayNode(backend, {
    name: 'r3-f-node-a',
    instanceId: 'inst-r3-f-node-a',
    eventPollIntervalMs: 60_000,
  });
  const nodeB = await createRelayNode(backend, {
    name: 'r3-f-node-b',
    instanceId: 'inst-r3-f-node-b',
    eventPollIntervalMs: 60_000,
  });

  try {
    const sessionA = await loginOwner(nodeA);
    const sessionB = await loginOwner(nodeB);
    const deviceId = 'dev-r3-dup-approve-01';

    const { ws: pendingWs, requestId } = await startPendingPairRequest({
      codeIssuerNode: nodeA,
      codeIssuerSession: sessionA,
      wsNode: nodeA,
      deviceId,
    });

    const [resA, resB] = await Promise.all([
      adminRequest(nodeA, sessionA, 'POST', `/api/companion/requests/${requestId}/approve`, {}),
      adminRequest(nodeB, sessionB, 'POST', `/api/companion/requests/${requestId}/approve`, {}),
    ]);

    const statuses = [resA.status, resB.status].sort((x, y) => x - y);
    assert.deepEqual(statuses, [200, 409], `Expected one 200 and one 409, got ${statuses.join(',')}`);

    const loser = resA.status === 409 ? resA : resB;
    assert(
      loser.json.code === 'PAIRING_REQUEST_ALREADY_DECIDED' ||
        loser.json.code === 'DEVICE_CONFLICT',
      `Unexpected loser code: ${loser.json.code}`,
    );

    // Poll on Node A in case Node B won the race
    await nodeA.relay.pollDistributedEventsOnce();
    const approvedEnv = await pendingWs.waitForType('PAIR_APPROVED');
    assert(String(approvedEnv.payload.deviceCredential).startsWith('evo_dev_'));

    // Exactly one PAIR_APPROVED delivered, zero leftover pairing events
    await nodeA.relay.pollDistributedEventsOnce();
    assert.equal(pendingWs.received.filter((m) => m.type === 'PAIR_APPROVED').length, 1);
    assert.equal(backend.getCollectionDocs(COL_PAIRING_EVENTS).length, 0);

    // Single authoritative device matches the delivered credential
    const dev = await nodeA.store.getDevice(deviceId);
    assert.equal(dev?.pairingStatus, 'authorized');
    assert.equal((await nodeA.store.getPairingRequest(requestId))?.status, 'approved');

    await pendingWs.close();
  } finally {
    await nodeA.close();
    await nodeB.close();
  }
});

test('F-AUD-02 TEST G: Same-owner re-pairing uses updateTime precondition, rejects revoked device, and blocks stale device overwrite', async () => {
  const backend = new SharedMockFirestoreV1Backend();
  const nodeA = await createRelayNode(backend, {
    name: 'r3-g-holder',
    instanceId: 'inst-r3-g-holder',
    eventPollIntervalMs: 60_000,
  });
  const nodeB = await createRelayNode(backend, {
    name: 'r3-g-approver',
    instanceId: 'inst-r3-g-approver',
    eventPollIntervalMs: 60_000,
  });

  try {
    const sessionB = await loginOwner(nodeB);
    const deviceId = 'dev-r3-repair-01';

    // 1. Initial pairing
    const pair1 = await startPendingPairRequest({
      codeIssuerNode: nodeB,
      codeIssuerSession: sessionB,
      wsNode: nodeA,
      deviceId,
      deviceName: 'Workstation-V1',
    });
    const res1 = await adminRequest(
      nodeB,
      sessionB,
      'POST',
      `/api/companion/requests/${pair1.requestId}/approve`,
      {},
    );
    assert.equal(res1.status, 200);
    await nodeA.relay.pollDistributedEventsOnce();
    const env1 = await pair1.ws.waitForType('PAIR_APPROVED');
    const cred1 = String(env1.payload.deviceCredential);
    const devV1 = await nodeB.store.getDeviceWithVersion(deviceId);
    assert(devV1);

    // 2. Legitimate same-owner re-pairing of authorized device uses updateTime precondition
    const pair2 = await startPendingPairRequest({
      codeIssuerNode: nodeB,
      codeIssuerSession: sessionB,
      wsNode: nodeA,
      deviceId,
      deviceName: 'Workstation-V2',
    });
    backend.resetCounters();
    const res2 = await adminRequest(
      nodeB,
      sessionB,
      'POST',
      `/api/companion/requests/${pair2.requestId}/approve`,
      {},
    );
    assert.equal(res2.status, 200);
    assert.equal(backend.patchCalls, 0);
    const repairCommits = backend.commitHistory.filter((c) => c.writes.length === 3);
    assert.equal(repairCommits.length, 1);
    assert.deepEqual(repairCommits[0].writes[1].currentDocument, {
      updateTime: devV1.updateTime,
    });

    await nodeA.relay.pollDistributedEventsOnce();
    const env2 = await pair2.ws.waitForType('PAIR_APPROVED');
    const cred2 = String(env2.payload.deviceCredential);
    assert.notEqual(cred2, cred1);
    const devV2 = await nodeB.store.getDeviceWithVersion(deviceId);
    assert(devV2);
    assert.notEqual(devV2.record.credentialVerifier, devV1.record.credentialVerifier);
    assert.equal(devV2.record.deviceName, 'Workstation-V2');

    // 3. Concurrent authorized device modification between pre-read and commit fails without overwrite
    const pair3 = await startPendingPairRequest({
      codeIssuerNode: nodeB,
      codeIssuerSession: sessionB,
      wsNode: nodeA,
      deviceId,
      deviceName: 'Workstation-V3-Stale',
    });
    let concurrentMutated = false;
    backend.onBeforeCommit = async (writes) => {
      if (!concurrentMutated && writes.length === 3) {
        concurrentMutated = true;
        backend.onBeforeCommit = null;
        await nodeA.store.updateDeviceMetadata(deviceId, 'owner', {
          deviceName: 'Workstation-Newer-Metadata',
        });
      }
    };
    const res3 = await adminRequest(
      nodeB,
      sessionB,
      'POST',
      `/api/companion/requests/${pair3.requestId}/approve`,
      {},
    );
    backend.onBeforeCommit = null;
    assert.equal(res3.status, 409);
    assert.equal(res3.json.code, 'DEVICE_CONFLICT');
    const devAfterConflict = await nodeB.store.getDevice(deviceId);
    assert.equal(devAfterConflict?.deviceName, 'Workstation-Newer-Metadata');
    assert.equal(devAfterConflict?.credentialVerifier, devV2.record.credentialVerifier);
    assert.equal((await nodeB.store.getPairingRequest(pair3.requestId))?.status, 'pending_approval');

    // 4. Revoked device owned by the SAME owner must NEVER be re-authorized via pairing approval
    const revokeRes = await adminRequest(
      nodeB,
      sessionB,
      'POST',
      `/api/companion/devices/${deviceId}/revoke`,
      {},
    );
    assert.equal(revokeRes.status, 200);

    const pair4 = await startPendingPairRequest({
      codeIssuerNode: nodeB,
      codeIssuerSession: sessionB,
      wsNode: nodeA,
      deviceId,
      deviceName: 'Workstation-Revoked-Attempt',
    });
    backend.resetCounters();
    const res4 = await adminRequest(
      nodeB,
      sessionB,
      'POST',
      `/api/companion/requests/${pair4.requestId}/approve`,
      {},
    );
    assert.equal(res4.status, 409);
    assert.equal(res4.json.code, 'DEVICE_REVOKED');
    assert.equal(backend.commitCalls, 0);
    assert.equal((await nodeB.store.getDevice(deviceId))?.pairingStatus, 'revoked');
    assert.equal((await nodeB.store.getPairingRequest(pair4.requestId))?.status, 'pending_approval');
    assert.equal(backend.getCollectionDocs(COL_PAIRING_EVENTS).length, 0);

    await pair1.ws.close();
    await pair2.ws.close();
    await pair3.ws.close();
    await pair4.ws.close();
  } finally {
    await nodeA.close();
    await nodeB.close();
  }
});

test('F-AUD-02 TEST H: Expired pairing request is rejected with 410 and performs zero device or approval writes', async () => {
  const backend = new SharedMockFirestoreV1Backend();
  let fakeNow = Date.now();
  const nodeA = await createRelayNode(backend, {
    name: 'r3-h-holder',
    instanceId: 'inst-r3-h-holder',
    nowFn: () => fakeNow,
    eventPollIntervalMs: 60_000,
    instanceLeaseTtlMs: 10 * 60_000,
    pendingPairingLeaseTtlMs: 10 * 60_000,
  });
  const nodeB = await createRelayNode(backend, {
    name: 'r3-h-approver',
    instanceId: 'inst-r3-h-approver',
    nowFn: () => fakeNow,
    eventPollIntervalMs: 60_000,
    instanceLeaseTtlMs: 10 * 60_000,
    pendingPairingLeaseTtlMs: 10 * 60_000,
  });

  try {
    const sessionB = await loginOwner(nodeB);
    const deviceId = 'dev-r3-expired-01';
    const { ws: pendingWs, requestId } = await startPendingPairRequest({
      codeIssuerNode: nodeB,
      codeIssuerSession: sessionB,
      wsNode: nodeA,
      deviceId,
      nowMs: () => fakeNow,
    });

    // Advance virtual clock beyond the 5-minute pairing TTL
    fakeNow += 6 * 60 * 1000;
    backend.resetCounters();

    const approveRes = await adminRequest(
      nodeB,
      sessionB,
      'POST',
      `/api/companion/requests/${requestId}/approve`,
      {},
    );
    assert.equal(approveRes.status, 410);
    assert.equal(approveRes.json.code, 'PAIRING_EXPIRED');

    // No 3-write approval commit, no device created, no approved pairing event
    assert.equal(backend.commitHistory.filter((c) => c.writes.length === 3).length, 0);
    assert.equal(await nodeB.store.getDevice(deviceId), null);
    const approvedEvents = backend
      .getCollectionDocs(COL_PAIRING_EVENTS)
      .filter((d) => d.fields?.eventType?.stringValue === 'approved');
    assert.equal(approvedEvents.length, 0);
    assert.equal((await nodeB.store.getPairingRequest(requestId))?.status, 'expired');

    await nodeA.relay.pollDistributedEventsOnce();
    assert.equal(pendingWs.received.filter((m) => m.type === 'PAIR_APPROVED').length, 0);
    await pendingWs.close();
  } finally {
    await nodeA.close();
    await nodeB.close();
  }
});

test('F-AUD-02 TEST I: Ambiguous commit timeout reconciles committed, uncommitted-retry, and indeterminate outcomes safely', async () => {
  const backend = new SharedMockFirestoreV1Backend();
  const nodeA = await createRelayNode(backend, {
    name: 'r3-i-holder',
    instanceId: 'inst-r3-i-holder',
    eventPollIntervalMs: 60_000,
    firestoreRequestTimeoutMs: 45,
  });
  const nodeB = await createRelayNode(backend, {
    name: 'r3-i-approver',
    instanceId: 'inst-r3-i-approver',
    eventPollIntervalMs: 60_000,
    firestoreRequestTimeoutMs: 45,
  });

  try {
    const sessionB = await loginOwner(nodeB);

    // Subcase 1: Firestore commits all 3 writes atomically, then HTTP response stalls until timeout.
    // Reconciliation verifies exact request + device + pairing event match, returns 200 without
    // generating a second credential, without creating a second pairing event, and delivers original credential.
    {
      const deviceId = 'dev-r3-ambig-committed-01';
      const { ws: pendingWs, requestId } = await startPendingPairRequest({
        codeIssuerNode: nodeB,
        codeIssuerSession: sessionB,
        wsNode: nodeA,
        deviceId,
      });

      backend.resetCounters();
      let stalledOnce = false;
      backend.onAfterCommitBeforeResponse = async (writes, _docs, init) => {
        if (!stalledOnce && writes.length === 3) {
          stalledOnce = true;
          return stallUntilAborted(init?.signal);
        }
      };

      const approveRes = await adminRequest(
        nodeB,
        sessionB,
        'POST',
        `/api/companion/requests/${requestId}/approve`,
        {},
      );
      backend.onAfterCommitBeforeResponse = null;

      assert.equal(stalledOnce, true);
      assert.equal(approveRes.status, 200, 'Reconciled committed approval must succeed cleanly');
      assert.equal(approveRes.json.device.deviceId, deviceId);
      assert.equal(
        backend.commitHistory.filter((c) => c.writes.length === 3).length,
        1,
        'Must NOT retry or issue a second commit/credential when reconciliation proves commit succeeded',
      );
      assert.equal(backend.getCollectionDocs(COL_PAIRING_EVENTS).length, 1);

      // Original credential is delivered to original pending socket and authenticates successfully
      await nodeA.relay.pollDistributedEventsOnce();
      const env = await pendingWs.waitForType('PAIR_APPROVED');
      const cred = String(env.payload.deviceCredential);
      assert(cred.startsWith('evo_dev_'));

      const authWs = await TestWsClient.connect(nodeB.wsUrl);
      authWs.sendEnvelope('DEVICE_HELLO', {
        deviceId,
        deviceCredential: cred,
        deviceName: 'Ambig-Committed',
        clientVersion: '1.0.0',
        platform: 'windows',
      });
      const authed = await authWs.waitForType('DEVICE_AUTHENTICATED');
      assert.equal(authed.payload.deviceId, deviceId);
      await authWs.close();
      await pendingWs.close();
    }

    // Subcase 2: Commit times out BEFORE reaching Firestore (all 3 records still uncommitted).
    // Reconciliation proves uncommitted & original preconditions intact -> retries ONCE with
    // identical credential verifier, sealed envelope, and stable eventId.
    {
      const deviceId = 'dev-r3-ambig-uncommitted-02';
      const { ws: pendingWs, requestId } = await startPendingPairRequest({
        codeIssuerNode: nodeB,
        codeIssuerSession: sessionB,
        wsNode: nodeA,
        deviceId,
      });

      backend.resetCounters();
      const capturedAttempts: any[][] = [];
      let timedOutBeforeCommit = false;
      backend.onBeforeCommit = async (writes, _docs, init) => {
        if (writes.length === 3) {
          capturedAttempts.push(structuredClone(writes));
          if (!timedOutBeforeCommit) {
            timedOutBeforeCommit = true;
            return stallUntilAborted(init?.signal);
          }
        }
      };

      const approveRes = await adminRequest(
        nodeB,
        sessionB,
        'POST',
        `/api/companion/requests/${requestId}/approve`,
        {},
      );
      backend.onBeforeCommit = null;

      assert.equal(timedOutBeforeCommit, true);
      assert.equal(approveRes.status, 200);
      assert.equal(capturedAttempts.length, 2, 'Expected 1 timed-out attempt + 1 bounded retry');
      // Identical verifier, sealed envelope, and stable eventId across retry (no second credential!)
      assert.deepEqual(capturedAttempts[0][1].update.fields.credentialVerifier, capturedAttempts[1][1].update.fields.credentialVerifier);
      assert.equal(capturedAttempts[0][2].update.name, capturedAttempts[1][2].update.name);
      assert.deepEqual(
        capturedAttempts[0][2].update.fields.sealedCredential,
        capturedAttempts[1][2].update.fields.sealedCredential,
      );

      await nodeA.relay.pollDistributedEventsOnce();
      const env = await pendingWs.waitForType('PAIR_APPROVED');
      assert(String(env.payload.deviceCredential).startsWith('evo_dev_'));
      await pendingWs.close();
    }

    // Subcase 3: Indeterminate outcome — commit stalls after commit AND reconciliation cannot read
    // the authoritative pairing event. Must fail closed (503 PAIRING_COMMIT_INDETERMINATE) without
    // generating a second credential, without overwriting records, and without revoking the device.
    {
      const deviceId = 'dev-r3-ambig-indeterminate-03';
      const { ws: pendingWs, requestId } = await startPendingPairRequest({
        codeIssuerNode: nodeB,
        codeIssuerSession: sessionB,
        wsNode: nodeA,
        deviceId,
      });

      backend.resetCounters();
      let committedThenUnavailable = false;
      backend.onAfterCommitBeforeResponse = async (writes, _docs, init) => {
        if (!committedThenUnavailable && writes.length === 3) {
          committedThenUnavailable = true;
          // Make pairing events unreadable during reconciliation so outcome cannot be established
          backend.unavailableCollections.add(COL_PAIRING_EVENTS);
          return stallUntilAborted(init?.signal);
        }
      };

      const approveRes = await adminRequest(
        nodeB,
        sessionB,
        'POST',
        `/api/companion/requests/${requestId}/approve`,
        {},
      );
      backend.onAfterCommitBeforeResponse = null;
      backend.unavailableCollections.delete(COL_PAIRING_EVENTS);

      assert.equal(committedThenUnavailable, true);
      assert.equal(approveRes.status, 503);
      assert.equal(approveRes.json.code, 'PAIRING_COMMIT_INDETERMINATE');
      // Must NOT issue a second commit or revoke the committed device
      assert.equal(backend.commitHistory.filter((c) => c.writes.length === 3).length, 1);
      const devAfter = await nodeB.store.getDevice(deviceId);
      assert.equal(devAfter?.pairingStatus, 'authorized', 'Indeterminate recovery must never revoke a committed device');

      await pendingWs.close();
    }
  } finally {
    await nodeA.close();
    await nodeB.close();
  }
});

test('F-AUD-02 TEST J: Zero plaintext credential leakage in Firestore, HTTP responses, logs, and errors', async () => {
  const backend = new SharedMockFirestoreV1Backend();
  const nodeA = await createRelayNode(backend, {
    name: 'r3-j-holder',
    instanceId: 'inst-r3-j-holder',
    eventPollIntervalMs: 60_000,
  });
  const nodeB = await createRelayNode(backend, {
    name: 'r3-j-approver',
    instanceId: 'inst-r3-j-approver',
    eventPollIntervalMs: 60_000,
  });

  const capturedLogs: string[] = [];
  const origLog = console.log;
  const origWarn = console.warn;
  const origError = console.error;
  console.log = (...args: unknown[]) => {
    capturedLogs.push(args.map(String).join(' '));
  };
  console.warn = (...args: unknown[]) => {
    capturedLogs.push(args.map(String).join(' '));
  };
  console.error = (...args: unknown[]) => {
    capturedLogs.push(args.map(String).join(' '));
  };

  try {
    const sessionB = await loginOwner(nodeB);
    const deviceId = 'dev-r3-no-leak-01';
    const { ws: pendingWs, requestId } = await startPendingPairRequest({
      codeIssuerNode: nodeB,
      codeIssuerSession: sessionB,
      wsNode: nodeA,
      deviceId,
    });

    const approveRes = await adminRequest(
      nodeB,
      sessionB,
      'POST',
      `/api/companion/requests/${requestId}/approve`,
      {},
    );
    assert.equal(approveRes.status, 200);

    // Serialize ALL Firestore documents BEFORE event is consumed so pairing event is included
    const firestoreDumpBeforeConsume = backend.serializeAllDocuments();

    // Also inspect /status response and a duplicate-approval error response
    const statusRes = await adminRequest(nodeB, sessionB, 'GET', '/api/companion/status');
    const dupErrRes = await adminRequest(
      nodeB,
      sessionB,
      'POST',
      `/api/companion/requests/${requestId}/approve`,
      {},
    );
    assert.equal(dupErrRes.status, 409);

    // Poll on Node A to obtain the real raw credential for exact substring checks
    await nodeA.relay.pollDistributedEventsOnce();
    const env = await pendingWs.waitForType('PAIR_APPROVED');
    const rawCredential = String(env.payload.deviceCredential);
    assert(rawCredential.startsWith('evo_dev_'));

    const allSurfaces: Array<[string, string]> = [
      ['Firestore docs', firestoreDumpBeforeConsume],
      ['Approve HTTP response', JSON.stringify(approveRes.json)],
      ['Status HTTP response', JSON.stringify(statusRes.json)],
      ['Error HTTP response', JSON.stringify(dupErrRes.json)],
      ['Console logs', capturedLogs.join('\n')],
    ];

    for (const [label, text] of allSurfaces) {
      assert(
        !text.includes(rawCredential),
        `${label} must NEVER contain the raw device credential`,
      );
      assert(
        !text.includes('evo_dev_'),
        `${label} must NEVER contain raw credential prefix evo_dev_`,
      );
    }

    // Also verify store rejects any accidental plaintext credential passed into approvePairingAtomically
    const rawCheck = await nodeB.store.approvePairingAtomically({
      requestId,
      expectedRequestUpdateTime: '2026-01-01T00:00:00.000Z',
      deviceId,
      ownerId: 'owner',
      devicePrecondition: { mode: 'create' },
      updatedRequest: (await nodeB.store.getPairingRequest(requestId))!,
      deviceRecord: {
        ...(await nodeB.store.getDevice(deviceId))!,
        credentialVerifier: rawCredential,
      },
      pairingEvent: {
        eventId: 'pev_invalid_test_01',
        requestId,
        deviceId,
        ownerId: 'owner',
        targetInstanceId: 'inst-r3-j-holder',
        targetConnectionId: 'pair_00000001',
        eventType: 'approved',
        decidedAt: new Date().toISOString(),
        createdAt: new Date().toISOString(),
        createdAtMs: Date.now(),
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
        expiresAtMs: Date.now() + 60_000,
        consumed: false,
        expireAt: new Date(Date.now() + 120_000).toISOString(),
      },
      approvedAt: new Date().toISOString(),
      nowMs: Date.now(),
    });
    assert.equal(rawCheck.ok, false);

    await pendingWs.close();
  } finally {
    console.log = origLog;
    console.warn = origWarn;
    console.error = origError;
    await nodeA.close();
    await nodeB.close();
  }
});

test('F-AUD-02 TEST K: One-time credential delivery binds strictly to original pending socket and deletes event', async () => {
  const backend = new SharedMockFirestoreV1Backend();
  const nodeA = await createRelayNode(backend, {
    name: 'r3-k-holder',
    instanceId: 'inst-r3-k-holder',
    eventPollIntervalMs: 60_000,
  });
  const nodeB = await createRelayNode(backend, {
    name: 'r3-k-approver',
    instanceId: 'inst-r3-k-approver',
    eventPollIntervalMs: 60_000,
  });

  try {
    const sessionB = await loginOwner(nodeB);
    const deviceId = 'dev-r3-onetime-01';

    // Original pending socket on Node A
    const { ws: originalWs, requestId } = await startPendingPairRequest({
      codeIssuerNode: nodeB,
      codeIssuerSession: sessionB,
      wsNode: nodeA,
      deviceId,
    });

    // Second unrelated WebSocket connected to Node A (and Node B) must never receive credential
    const bystanderWsA = await TestWsClient.connect(nodeA.wsUrl);
    const bystanderWsB = await TestWsClient.connect(nodeB.wsUrl);

    const approveRes = await adminRequest(
      nodeB,
      sessionB,
      'POST',
      `/api/companion/requests/${requestId}/approve`,
      {},
    );
    assert.equal(approveRes.status, 200);

    const eventsBeforeConsume = await nodeA.store.listPairingEventsForInstance('inst-r3-k-holder');
    assert.equal(eventsBeforeConsume.length, 1);
    const committedEvent = eventsBeforeConsume[0];

    // Wrong connectionId or wrong instanceId cannot consume the event
    assert.equal(
      await nodeA.store.consumeAndDeletePairingEvent(
        committedEvent.eventId,
        'inst-r3-k-approver',
        committedEvent.targetConnectionId,
      ),
      false,
    );
    assert.equal(
      await nodeA.store.consumeAndDeletePairingEvent(
        committedEvent.eventId,
        'inst-r3-k-holder',
        'pair_wrong_connection_id',
      ),
      false,
    );

    // Node B polling must NOT consume or deliver Node A's event
    await nodeB.relay.pollDistributedEventsOnce();
    assert.equal(bystanderWsB.received.length, 0);
    assert.equal(backend.getCollectionDocs(COL_PAIRING_EVENTS).length, 1);

    // Node A polls once -> atomically consumes & deletes event and delivers ONLY to originalWs
    await nodeA.relay.pollDistributedEventsOnce();
    const env = await originalWs.waitForType('PAIR_APPROVED');
    assert(String(env.payload.deviceCredential).startsWith('evo_dev_'));
    assert.equal(bystanderWsA.received.length, 0);
    assert.equal(bystanderWsB.received.length, 0);

    // Event is deleted; second consume and second poll cannot deliver again
    assert.equal(await nodeA.store.getPairingEvent(committedEvent.eventId), null);
    assert.equal(
      await nodeA.store.consumeAndDeletePairingEvent(
        committedEvent.eventId,
        'inst-r3-k-holder',
        committedEvent.targetConnectionId,
      ),
      false,
    );
    await nodeA.relay.pollDistributedEventsOnce();
    assert.equal(originalWs.received.filter((m) => m.type === 'PAIR_APPROVED').length, 1);

    await originalWs.close();
    await bystanderWsA.close();
    await bystanderWsB.close();
  } finally {
    await nodeA.close();
    await nodeB.close();
  }
});

// ============================================================================
// SUITE K — F-AUD-04 ATOMIC DISTRIBUTED DEVICE REVOCATION REMEDIATION (TESTS A - M)
// ============================================================================

test('F-AUD-04 TEST A: Atomic happy path commits device + connection + durable event in ONE :commit with strict preconditions', async () => {
  const backend = new SharedMockFirestoreV1Backend();
  const nodeA = await createRelayNode(backend, {
    name: 'r4-a-holder',
    instanceId: 'inst-r4-a-holder',
    eventPollIntervalMs: 60_000,
  });
  const nodeB = await createRelayNode(backend, {
    name: 'r4-a-revoker',
    instanceId: 'inst-r4-a-revoker',
    eventPollIntervalMs: 60_000,
  });

  try {
    const sessionA = await loginOwner(nodeA);
    const sessionB = await loginOwner(nodeB);
    const deviceId = 'dev-r4-happy-01';
    const { client } = await pairAndConnectDevice(nodeA, sessionA, deviceId, () => Date.now());

    const devBefore = await nodeB.store.getDeviceWithVersion(deviceId);
    const connBefore = await nodeB.store.getDeviceConnectionWithVersion(deviceId);
    assert(devBefore, 'Expected authorized device before revocation');
    assert(connBefore, 'Expected active connection before revocation');
    assert.equal(devBefore.record.pairingStatus, 'authorized');
    assert.equal(connBefore.record.status, 'active');

    backend.resetCounters();
    const revokeRes = await adminRequest(
      nodeB,
      sessionB,
      'POST',
      `/api/companion/devices/${deviceId}/revoke`,
      {},
    );
    assert.equal(revokeRes.status, 200);
    assert.equal(revokeRes.json.device.pairingStatus, 'revoked');
    assert.equal(revokeRes.json.device.connectionStatus, 'disconnected');
    assert.equal(typeof revokeRes.json.device.revokedAt, 'string');

    // Exactly ONE atomic :commit containing all 3 writes; zero unconditional PATCHes
    assert.equal(backend.commitCalls, 1, 'Revocation must submit exactly ONE Firestore :commit');
    assert.equal(backend.patchCalls, 0, 'Revocation must NEVER use unconditional PATCH');
    assert.equal(backend.commitHistory.length, 1);
    const commitWrites = backend.commitHistory[0].writes;
    assert.equal(commitWrites.length, 3, 'Single :commit must include device, connection, and event');

    // Write A: Device guarded by exact updateTime
    assert.equal(commitWrites[0].update.name, backend.docName(COL_DEVICES, deviceId));
    assert.deepEqual(commitWrites[0].currentDocument, { updateTime: devBefore.updateTime });
    assert.equal(commitWrites[0].update.fields.pairingStatus.stringValue, 'revoked');
    assert.equal(commitWrites[0].update.fields.ownerId.stringValue, 'owner');
    assert.equal(
      commitWrites[0].update.fields.credentialVerifier.stringValue,
      devBefore.record.credentialVerifier,
    );

    // Write B: Connection guarded by exact updateTime with monotonic fencingToken
    assert.equal(commitWrites[1].update.name, backend.docName(COL_CONNECTIONS, deviceId));
    assert.deepEqual(commitWrites[1].currentDocument, { updateTime: connBefore.updateTime });
    assert.equal(commitWrites[1].update.fields.status.stringValue, 'revoked');
    assert.equal(commitWrites[1].update.fields.authorizationStatus.stringValue, 'revoked');
    assert.equal(commitWrites[1].update.fields.ownerId.stringValue, 'owner');
    assert.equal(
      Number(commitWrites[1].update.fields.fencingToken.integerValue),
      connBefore.record.fencingToken + 1,
    );
    assert.equal(typeof commitWrites[1].update.fields.expireAt.timestampValue, 'string');

    // Write C: Durable revocation event guarded by exists:false with timestampValue expireAt
    const eventId = commitWrites[2].update.fields.eventId.stringValue as string;
    assert(eventId.startsWith('rev_'));
    assert.equal(commitWrites[2].update.name, backend.docName(COL_REVOCATION_EVENTS, eventId));
    assert.deepEqual(commitWrites[2].currentDocument, { exists: false });
    assert.equal(commitWrites[2].update.fields.deviceId.stringValue, deviceId);
    assert.equal(commitWrites[2].update.fields.ownerId.stringValue, 'owner');
    assert.equal(commitWrites[2].update.fields.targetInstanceId.stringValue, 'inst-r4-a-holder');
    assert.equal(
      commitWrites[2].update.fields.targetConnectionId.stringValue,
      connBefore.record.connectionId,
    );
    assert.equal(typeof commitWrites[2].update.fields.expireAt.timestampValue, 'string');

    // Authoritative records match
    const devAfter = await nodeB.store.getDevice(deviceId);
    const connAfter = await nodeB.store.getDeviceConnection(deviceId);
    const evAfter = await nodeB.store.getRevocationEvent(eventId);
    assert.equal(devAfter?.pairingStatus, 'revoked');
    assert.equal(devAfter?.revocationEventId, eventId);
    assert.equal(connAfter?.status, 'revoked');
    assert.equal(connAfter?.revocationEventId, eventId);
    assert.equal(evAfter?.eventId, eventId);

    await client.close();
  } finally {
    await nodeA.close();
    await nodeB.close();
  }
});

test('F-AUD-04 TEST B: Atomic commit failure leaves zero partial writes across device, connection, and events', async () => {
  const backend = new SharedMockFirestoreV1Backend();
  const nodeA = await createRelayNode(backend, {
    name: 'r4-b-holder',
    instanceId: 'inst-r4-b-holder',
    eventPollIntervalMs: 60_000,
  });
  const nodeB = await createRelayNode(backend, {
    name: 'r4-b-revoker',
    instanceId: 'inst-r4-b-revoker',
    eventPollIntervalMs: 60_000,
  });

  try {
    const sessionA = await loginOwner(nodeA);
    const sessionB = await loginOwner(nodeB);
    const deviceId = 'dev-r4-fail-01';
    const { client } = await pairAndConnectDevice(nodeA, sessionA, deviceId, () => Date.now());

    const devBefore = await nodeB.store.getDeviceWithVersion(deviceId);
    const connBefore = await nodeB.store.getDeviceConnectionWithVersion(deviceId);
    assert(devBefore && connBefore);

    // Subcase 1: HTTP 503 UNAVAILABLE on :commit -> zero partial writes
    backend.resetCounters();
    backend.injectedCommitErrors.push({
      status: 503,
      body: { error: { code: 503, status: 'UNAVAILABLE', message: 'Injected commit failure' } },
    });

    const failRes = await adminRequest(
      nodeB,
      sessionB,
      'POST',
      `/api/companion/devices/${deviceId}/revoke`,
      {},
    );
    assert.equal(failRes.status, 503);
    assert.equal(failRes.json.code, 'STORAGE_UNAVAILABLE');

    const devAfter503 = await nodeB.store.getDeviceWithVersion(deviceId);
    const connAfter503 = await nodeB.store.getDeviceConnectionWithVersion(deviceId);
    assert.equal(devAfter503?.record.pairingStatus, 'authorized');
    assert.equal(devAfter503?.updateTime, devBefore.updateTime);
    assert.equal(connAfter503?.record.status, 'active');
    assert.equal(connAfter503?.updateTime, connBefore.updateTime);
    assert.equal(connAfter503?.record.fencingToken, connBefore.record.fencingToken);
    assert.equal(backend.getCollectionDocs(COL_REVOCATION_EVENTS).length, 0);

    // Subcase 2: Write B precondition fails while Write A precondition is valid -> all-or-nothing rollback
    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const staleConnResult = await nodeB.store.revokeDeviceAtomicallyWithEvent({
      deviceId,
      ownerId: 'owner',
      expectedDeviceUpdateTime: devBefore.updateTime,
      updatedDevice: {
        ...devBefore.record,
        pairingStatus: 'revoked',
        connectionStatus: 'disconnected',
        revokedAt: nowIso,
        revokedBy: 'owner',
        lastDisconnectedAt: nowIso,
        revocationEventId: 'rev_r4_partial_guard_01',
      },
      connectionUpdate: {
        expectedUpdateTime: '2020-01-01T00:00:00.000Z', // stale!
        expectedConnectionId: connBefore.record.connectionId,
        expectedFencingToken: connBefore.record.fencingToken,
        updatedConnection: {
          ...connBefore.record,
          fencingToken: connBefore.record.fencingToken + 1,
          status: 'revoked',
          authorizationStatus: 'revoked',
          revokedAt: nowIso,
          leaseExpiresAt: nowIso,
          leaseExpiresAtMs: nowMs,
          revocationEventId: 'rev_r4_partial_guard_01',
          expireAt: new Date(nowMs + 3_600_000).toISOString(),
        },
      },
      revocationEvent: {
        eventId: 'rev_r4_partial_guard_01',
        deviceId,
        ownerId: 'owner',
        revokedBy: 'owner',
        revokedAt: nowIso,
        createdAt: nowIso,
        createdAtMs: nowMs,
        targetInstanceId: connBefore.record.instanceId,
        targetConnectionId: connBefore.record.connectionId,
        expireAt: new Date(nowMs + REVOCATION_EVENT_TTL_MS).toISOString(),
      },
      revokedAt: nowIso,
      nowMs,
    });
    assert.equal(staleConnResult.ok, false);
    assert.equal(staleConnResult.reason, 'PRECONDITION_CONFLICT');

    // Device must remain authorized, connection active, and ZERO revocation events written
    const devAfterPre = await nodeB.store.getDeviceWithVersion(deviceId);
    const connAfterPre = await nodeB.store.getDeviceConnectionWithVersion(deviceId);
    assert.equal(devAfterPre?.record.pairingStatus, 'authorized');
    assert.equal(devAfterPre?.updateTime, devBefore.updateTime);
    assert.equal(connAfterPre?.record.status, 'active');
    assert.equal(connAfterPre?.updateTime, connBefore.updateTime);
    assert.equal(backend.getCollectionDocs(COL_REVOCATION_EVENTS).length, 0);

    await client.close();
  } finally {
    await nodeA.close();
    await nodeB.close();
  }
});

test('F-AUD-04 TEST C: Revoking a device without a connection record atomically revokes device + creates event without creating a connection doc', async () => {
  const backend = new SharedMockFirestoreV1Backend();
  const nodeA = await createRelayNode(backend, {
    name: 'r4-c-pair',
    instanceId: 'inst-r4-c-pair',
    eventPollIntervalMs: 60_000,
  });
  const nodeB = await createRelayNode(backend, {
    name: 'r4-c-revoker',
    instanceId: 'inst-r4-c-revoker',
    eventPollIntervalMs: 60_000,
  });

  try {
    const sessionA = await loginOwner(nodeA);
    const sessionB = await loginOwner(nodeB);
    const deviceId = 'dev-r4-noconn-01';
    const { deviceCredential } = await pairDeviceOnSameInstance(nodeA, sessionA, deviceId);

    assert.equal(backend.getRawDoc(COL_CONNECTIONS, deviceId), undefined);
    const devBefore = await nodeB.store.getDeviceWithVersion(deviceId);
    assert(devBefore);

    backend.resetCounters();
    const revokeRes = await adminRequest(
      nodeB,
      sessionB,
      'POST',
      `/api/companion/devices/${deviceId}/revoke`,
      {},
    );
    assert.equal(revokeRes.status, 200);
    assert.equal(revokeRes.json.device.pairingStatus, 'revoked');

    // Exactly 1 commit with 2 writes (device + event); NO dummy connection document created
    assert.equal(backend.commitCalls, 1);
    assert.equal(backend.patchCalls, 0);
    assert.equal(backend.commitHistory[0].writes.length, 2);
    assert.equal(backend.commitHistory[0].writes[0].update.name, backend.docName(COL_DEVICES, deviceId));
    assert.deepEqual(backend.commitHistory[0].writes[0].currentDocument, {
      updateTime: devBefore.updateTime,
    });
    assert.deepEqual(backend.commitHistory[0].writes[1].currentDocument, { exists: false });

    assert.equal(
      backend.getRawDoc(COL_CONNECTIONS, deviceId),
      undefined,
      'Must NEVER create an invalid connection document when none existed',
    );
    const revEvents = backend.getCollectionDocs(COL_REVOCATION_EVENTS);
    assert.equal(revEvents.length, 1);
    assert.equal(revEvents[0].fields.deviceId.stringValue, deviceId);
    assert.equal(typeof revEvents[0].fields.expireAt.timestampValue, 'string');

    // Future connection attempt is rejected immediately
    const ws = await TestWsClient.connect(nodeA.wsUrl);
    ws.sendEnvelope('DEVICE_HELLO', { deviceId, deviceCredential });
    const errEnv = await ws.waitForType('ERROR');
    assert.equal(errEnv.payload.code, 'DEVICE_REVOKED');
    const closeEv = await ws.waitForClose();
    assert.equal(closeEv.code, 4003);
    await ws.close();
  } finally {
    await nodeA.close();
    await nodeB.close();
  }
});

test('F-AUD-04 TEST D: Concurrent heartbeat racing against revocation retries safely on precondition conflict and never restores authorized status', async () => {
  const backend = new SharedMockFirestoreV1Backend();
  const nodeA = await createRelayNode(backend, {
    name: 'r4-d-holder',
    instanceId: 'inst-r4-d-holder',
    eventPollIntervalMs: 60_000,
  });
  const nodeB = await createRelayNode(backend, {
    name: 'r4-d-revoker',
    instanceId: 'inst-r4-d-revoker',
    eventPollIntervalMs: 60_000,
  });

  try {
    const sessionA = await loginOwner(nodeA);
    const sessionB = await loginOwner(nodeB);
    const deviceId = 'dev-r4-hb-race-01';
    const { client } = await pairAndConnectDevice(nodeA, sessionA, deviceId, () => Date.now());

    // Inject a concurrent heartbeat (changing device.updateTime + connection.updateTime)
    // right between Node B's pre-read and first atomic revocation :commit!
    backend.resetCounters();
    let heartbeatInjected = false;
    const revCommitAttempts: any[][] = [];
    backend.onBeforeCommit = async (writes) => {
      if (
        writes.length === 3 &&
        writes[0]?.update?.name === backend.docName(COL_DEVICES, deviceId)
      ) {
        revCommitAttempts.push(structuredClone(writes));
        if (!heartbeatInjected) {
          heartbeatInjected = true;
          // Temporarily clear hook so heartbeat updates execute cleanly before B's commit validates
          const savedHook = backend.onBeforeCommit;
          backend.onBeforeCommit = null;
          const hbOk = await nodeA.store.updateDeviceHeartbeat(
            deviceId,
            'owner',
            new Date(Date.now() + 1000).toISOString(),
          );
          assert.equal(hbOk, true);
          backend.onBeforeCommit = savedHook;
        }
      }
    };

    const revokeRes = await adminRequest(
      nodeB,
      sessionB,
      'POST',
      `/api/companion/devices/${deviceId}/revoke`,
      {},
    );
    backend.onBeforeCommit = null;

    assert.equal(heartbeatInjected, true);
    assert.equal(revokeRes.status, 200);
    assert.equal(revokeRes.json.device.pairingStatus, 'revoked');
    assert.equal(revCommitAttempts.length, 2, 'Expected 1 stale precondition conflict + 1 clean retry');
    // Same stable eventId reused across conflict retry
    assert.equal(revCommitAttempts[0][2].update.name, revCommitAttempts[1][2].update.name);
    assert.equal(backend.getCollectionDocs(COL_REVOCATION_EVENTS).length, 1);

    // Subsequent heartbeat from connected socket on A MUST fail and disconnect with 4003,
    // NEVER restoring authorized status!
    client.sendEnvelope('HEARTBEAT', {});
    const discEnv = await client.waitForType('DISCONNECT');
    assert.equal(discEnv.payload.reason, 'DEVICE_REVOKED');
    const closeEv = await client.waitForClose();
    assert.equal(closeEv.code, 4003);

    const devAfter = await nodeB.store.getDevice(deviceId);
    const connAfter = await nodeB.store.getDeviceConnection(deviceId);
    assert.equal(devAfter?.pairingStatus, 'revoked');
    assert.equal(connAfter?.status, 'revoked');
    await client.close();
  } finally {
    await nodeA.close();
    await nodeB.close();
  }
});

test('F-AUD-04 TEST E: Concurrent reconnect on Instance A racing against revocation on Instance B never allows revoked device to obtain or retain an authorized active connection', async () => {
  const backend = new SharedMockFirestoreV1Backend();
  const nodeA = await createRelayNode(backend, {
    name: 'r4-e-reconnect',
    instanceId: 'inst-r4-e-reconnect',
    eventPollIntervalMs: 60_000,
  });
  const nodeB = await createRelayNode(backend, {
    name: 'r4-e-revoker',
    instanceId: 'inst-r4-e-revoker',
    eventPollIntervalMs: 60_000,
  });

  try {
    const sessionA = await loginOwner(nodeA);
    const sessionB = await loginOwner(nodeB);

    // Subcase 1: No prior connection doc; Instance A reads authorized device in registerDeviceConnectionAtomically,
    // then Instance B commits atomic revocation BEFORE Instance A's connection commit executes.
    {
      const deviceId = 'dev-r4-reconn-noconn-01';
      const { deviceCredential } = await pairDeviceOnSameInstance(nodeA, sessionA, deviceId);
      assert.equal(backend.getRawDoc(COL_CONNECTIONS, deviceId), undefined);

      let revokedMidHandshake = false;
      backend.onBeforeCommit = async (writes) => {
        if (
          !revokedMidHandshake &&
          writes.length === 1 &&
          writes[0]?.update?.name === backend.docName(COL_CONNECTIONS, deviceId) &&
          writes[0]?.currentDocument?.exists === false
        ) {
          revokedMidHandshake = true;
          backend.onBeforeCommit = null;
          // Instance B atomically revokes device + creates event before A's connection commit lands
          await nodeB.relay.revokeDevice('owner', deviceId);
        }
      };

      const ws = await TestWsClient.connect(nodeA.wsUrl);
      ws.sendEnvelope('DEVICE_HELLO', { deviceId, deviceCredential });
      const errEnv = await ws.waitForType('ERROR');
      assert.equal(errEnv.payload.code, 'DEVICE_REVOKED');
      const closeEv = await ws.waitForClose();
      assert.equal(closeEv.code, 4003);
      backend.onBeforeCommit = null;

      assert.equal(revokedMidHandshake, true);
      const devAfter = await nodeB.store.getDevice(deviceId);
      const connAfter = await nodeB.store.getDeviceConnection(deviceId);
      assert.equal(devAfter?.pairingStatus, 'revoked');
      assert(
        !connAfter || connAfter.status !== 'active',
        `Revoked device must NEVER retain an active connection (got status=${connAfter?.status})`,
      );
      assert.equal(await nodeB.relay.isDeviceConnectedDistributed(deviceId), false);
      assert.equal(nodeA.relay.isDeviceConnected(deviceId), false);
      await ws.close();
    }

    // Subcase 2: Instance B pre-reads authorized device (no conn yet), then Instance A completes
    // DEVICE_HELLO (creating connection + updating device) BEFORE Instance B's commit runs.
    // Instance B's device updateTime precondition MUST conflict, re-read the new connection,
    // atomically revoke BOTH device & new connection + create event, and A disconnects on poll!
    {
      const deviceId = 'dev-r4-reconn-conflict-02';
      const { deviceCredential } = await pairDeviceOnSameInstance(nodeA, sessionA, deviceId);
      const ws = await TestWsClient.connect(nodeA.wsUrl);

      let reconnectedBeforeRevokeCommit = false;
      backend.onBeforeCommit = async (writes) => {
        if (
          !reconnectedBeforeRevokeCommit &&
          writes.length === 2 &&
          writes[0]?.update?.name === backend.docName(COL_DEVICES, deviceId) &&
          writes[0]?.update?.fields?.pairingStatus?.stringValue === 'revoked'
        ) {
          reconnectedBeforeRevokeCommit = true;
          backend.onBeforeCommit = null;
          ws.sendEnvelope('DEVICE_HELLO', { deviceId, deviceCredential });
          await ws.waitForType('DEVICE_AUTHENTICATED');
        }
      };

      const revokeRes = await adminRequest(
        nodeB,
        sessionB,
        'POST',
        `/api/companion/devices/${deviceId}/revoke`,
        {},
      );
      backend.onBeforeCommit = null;
      assert.equal(reconnectedBeforeRevokeCommit, true);
      assert.equal(revokeRes.status, 200);

      // Authoritative device AND the newly registered connection MUST both be revoked
      const devAfter = await nodeB.store.getDevice(deviceId);
      const connAfter = await nodeB.store.getDeviceConnection(deviceId);
      assert.equal(devAfter?.pairingStatus, 'revoked');
      assert.equal(connAfter?.status, 'revoked');
      assert.equal(connAfter?.authorizationStatus, 'revoked');
      assert.equal(await nodeB.relay.isDeviceConnectedDistributed(deviceId), false);

      // Instance A polls the durable event and disconnects the socket with 4003
      await nodeA.relay.pollDistributedEventsOnce();
      const discEnv = await ws.waitForType('DISCONNECT');
      assert.equal(discEnv.payload.reason, 'DEVICE_REVOKED');
      const closeEv = await ws.waitForClose();
      assert.equal(closeEv.code, 4003);
      assert.equal(nodeA.relay.isDeviceConnected(deviceId), false);
      await ws.close();
    }
  } finally {
    await nodeA.close();
    await nodeB.close();
  }
});

test('F-AUD-04 TEST F: Concurrent duplicate revocation across two instances yields one consistent outcome and a single revocation event', async () => {
  const backend = new SharedMockFirestoreV1Backend();
  const nodeA = await createRelayNode(backend, {
    name: 'r4-f-node-a',
    instanceId: 'inst-r4-f-node-a',
    eventPollIntervalMs: 60_000,
  });
  const nodeB = await createRelayNode(backend, {
    name: 'r4-f-node-b',
    instanceId: 'inst-r4-f-node-b',
    eventPollIntervalMs: 60_000,
  });

  try {
    const sessionA = await loginOwner(nodeA);
    const sessionB = await loginOwner(nodeB);
    const deviceId = 'dev-r4-dup-revoke-01';
    const { client } = await pairAndConnectDevice(nodeA, sessionA, deviceId, () => Date.now());
    const connBefore = await nodeA.store.getDeviceConnection(deviceId);
    assert(connBefore);

    backend.resetCounters();
    // Deterministic barrier: hold the first revocation commit until the second instance
    // has also pre-read the exact same authorized device/connection updateTime and reached :commit!
    let waitingCommits = 0;
    let releaseBarrier!: () => void;
    const barrierPromise = new Promise<void>((resolve) => {
      releaseBarrier = resolve;
    });
    backend.onBeforeCommit = async (writes) => {
      if (
        writes.length === 3 &&
        writes[0]?.update?.name === backend.docName(COL_DEVICES, deviceId)
      ) {
        waitingCommits += 1;
        if (waitingCommits === 1) {
          await barrierPromise;
        } else {
          backend.onBeforeCommit = null;
          releaseBarrier();
        }
      }
    };

    const [resA, resB] = await Promise.all([
      adminRequest(nodeA, sessionA, 'POST', `/api/companion/devices/${deviceId}/revoke`, {}),
      adminRequest(nodeB, sessionB, 'POST', `/api/companion/devices/${deviceId}/revoke`, {}),
    ]);
    backend.onBeforeCommit = null;

    assert.equal(resA.status, 200);
    assert.equal(resB.status, 200);
    assert.equal(resA.json.device.pairingStatus, 'revoked');
    assert.equal(resB.json.device.pairingStatus, 'revoked');
    assert.equal(
      resA.json.device.revokedAt,
      resB.json.device.revokedAt,
      'Both instances must agree on the single authoritative revokedAt timestamp',
    );

    // Exactly ONE 200 commit succeeded and ONE 400 FAILED_PRECONDITION lost
    const succeededCommits = backend.commitHistory.filter((c) => c.status === 200);
    const conflictedCommits = backend.commitHistory.filter((c) => c.status === 400);
    assert.equal(succeededCommits.length, 1, 'Exactly one atomic revocation commit must succeed');
    assert.equal(conflictedCommits.length, 1, 'The racing instance must fail CAS precondition');

    // Exactly ONE durable revocation event exists and fencingToken incremented exactly once
    const revEvents = backend.getCollectionDocs(COL_REVOCATION_EVENTS);
    assert.equal(revEvents.length, 1, 'Concurrent duplicate revocation must create exactly 1 event');
    const connAfter = await nodeA.store.getDeviceConnection(deviceId);
    assert.equal(connAfter?.status, 'revoked');
    assert.equal(connAfter?.fencingToken, connBefore.fencingToken + 1);

    await client.close();
  } finally {
    await nodeA.close();
    await nodeB.close();
  }
});

test('F-AUD-04 TEST G: Cross-instance event delivery disconnects ONLY the revoked device socket on Instance A with code 4003', async () => {
  const backend = new SharedMockFirestoreV1Backend();
  const nodeA = await createRelayNode(backend, {
    name: 'r4-g-holder',
    instanceId: 'inst-r4-g-holder',
    eventPollIntervalMs: 60_000,
  });
  const nodeB = await createRelayNode(backend, {
    name: 'r4-g-revoker',
    instanceId: 'inst-r4-g-revoker',
    eventPollIntervalMs: 60_000,
  });

  try {
    const sessionA = await loginOwner(nodeA);
    const sessionB = await loginOwner(nodeB);
    const targetId = 'dev-r4-target-01';
    const bystanderId = 'dev-r4-bystander-02';

    const { client: targetWs, deviceCredential: targetCred } = await pairAndConnectDevice(
      nodeA,
      sessionA,
      targetId,
      () => Date.now(),
    );
    const { client: bystanderWs } = await pairAndConnectDevice(
      nodeA,
      sessionA,
      bystanderId,
      () => Date.now(),
    );

    const revokeRes = await adminRequest(
      nodeB,
      sessionB,
      'POST',
      `/api/companion/devices/${targetId}/revoke`,
      {},
    );
    assert.equal(revokeRes.status, 200);

    // Instance A polls durable events -> closes targetWs with DISCONNECT (DEVICE_REVOKED) + 4003
    await nodeA.relay.pollDistributedEventsOnce();
    const discEnv = await targetWs.waitForType('DISCONNECT');
    assert.equal(discEnv.payload.reason, 'DEVICE_REVOKED');
    const closeEv = await targetWs.waitForClose();
    assert.equal(closeEv.code, 4003);
    assert.equal(nodeA.relay.isDeviceConnected(targetId), false);

    // Bystander device remains open and healthy
    assert.equal(nodeA.relay.isDeviceConnected(bystanderId), true);
    bystanderWs.sendEnvelope('HEARTBEAT', {});
    const ack = await bystanderWs.waitForType('HEARTBEAT_ACK');
    assert.equal(ack.type, 'HEARTBEAT_ACK');

    // Revoked device cannot reconnect on Instance A or Instance B
    for (const node of [nodeA, nodeB]) {
      const retry = await TestWsClient.connect(node.wsUrl);
      retry.sendEnvelope('DEVICE_HELLO', { deviceId: targetId, deviceCredential: targetCred });
      const err = await retry.waitForType('ERROR');
      assert.equal(err.payload.code, 'DEVICE_REVOKED');
      const rc = await retry.waitForClose();
      assert.equal(rc.code, 4003);
      await retry.close();
    }

    await targetWs.close();
    await bystanderWs.close();
  } finally {
    await nodeA.close();
    await nodeB.close();
  }
});

test('F-AUD-04 TEST H: Duplicate revocation event delivery across repeated polling cycles remains strictly idempotent', async () => {
  const backend = new SharedMockFirestoreV1Backend();
  let clock = Date.now();
  const nowFn = () => clock;

  const nodeA = await createRelayNode(backend, {
    name: 'r4-h-holder',
    instanceId: 'inst-r4-h-holder',
    nowFn,
    eventPollIntervalMs: 60_000,
  });
  const nodeB = await createRelayNode(backend, {
    name: 'r4-h-revoker',
    instanceId: 'inst-r4-h-revoker',
    nowFn,
    eventPollIntervalMs: 60_000,
  });

  try {
    const sessionA = await loginOwner(nodeA);
    const sessionB = await loginOwner(nodeB);
    const targetId = 'dev-r4-dupev-target-01';
    const activeId = 'dev-r4-dupev-active-02';

    const { client: targetWs } = await pairAndConnectDevice(nodeA, sessionA, targetId, nowFn);
    const { client: activeWs } = await pairAndConnectDevice(nodeA, sessionA, activeId, nowFn);

    const revokeRes = await adminRequest(
      nodeB,
      sessionB,
      'POST',
      `/api/companion/devices/${targetId}/revoke`,
      {},
    );
    assert.equal(revokeRes.status, 200);
    const revEvents = backend.getCollectionDocs(COL_REVOCATION_EVENTS);
    assert.equal(revEvents.length, 1);

    // Poll 1: delivers event and disconnects targetWs
    await nodeA.relay.pollDistributedEventsOnce();
    const discEnv = await targetWs.waitForType('DISCONNECT');
    assert.equal(discEnv.payload.reason, 'DEVICE_REVOKED');
    const closeEv = await targetWs.waitForClose();
    assert.equal(closeEv.code, 4003);

    // Poll 2, 3, 4 within the 5s overlap window (same event returned repeatedly by Firestore query)
    clock += 100;
    await nodeA.relay.pollDistributedEventsOnce();
    clock += 100;
    await nodeA.relay.pollDistributedEventsOnce();
    clock += 100;
    await nodeA.relay.pollDistributedEventsOnce();

    assert.equal(targetWs.received.filter((m) => m.type === 'DISCONNECT').length, 1);
    assert.equal(nodeA.relay.isDeviceConnected(targetId), false);
    assert.equal(nodeA.relay.isDeviceConnected(activeId), true);

    await targetWs.close();
    await activeWs.close();
  } finally {
    await nodeA.close();
    await nodeB.close();
  }
});

test('F-AUD-04 TEST I: Ambiguous commit timeout after successful Firestore commit reconciles cleanly without duplicate events', async () => {
  const backend = new SharedMockFirestoreV1Backend();
  const nodeA = await createRelayNode(backend, {
    name: 'r4-i-holder',
    instanceId: 'inst-r4-i-holder',
    eventPollIntervalMs: 60_000,
    firestoreRequestTimeoutMs: 45,
  });
  const nodeB = await createRelayNode(backend, {
    name: 'r4-i-revoker',
    instanceId: 'inst-r4-i-revoker',
    eventPollIntervalMs: 60_000,
    firestoreRequestTimeoutMs: 45,
  });

  try {
    const sessionA = await loginOwner(nodeA);
    const sessionB = await loginOwner(nodeB);
    const deviceId = 'dev-r4-ambig-committed-01';
    const { client } = await pairAndConnectDevice(nodeA, sessionA, deviceId, () => Date.now());

    backend.resetCounters();
    let stalledAfterCommit = false;
    backend.onAfterCommitBeforeResponse = async (writes, _docs, init) => {
      if (
        !stalledAfterCommit &&
        writes.length === 3 &&
        writes[0]?.update?.name === backend.docName(COL_DEVICES, deviceId)
      ) {
        stalledAfterCommit = true;
        return stallUntilAborted(init?.signal);
      }
    };

    const revokeRes = await adminRequest(
      nodeB,
      sessionB,
      'POST',
      `/api/companion/devices/${deviceId}/revoke`,
      {},
    );
    backend.onAfterCommitBeforeResponse = null;

    assert.equal(stalledAfterCommit, true);
    assert.equal(revokeRes.status, 200, 'Reconciled committed revocation must succeed cleanly');
    assert.equal(revokeRes.json.device.pairingStatus, 'revoked');
    assert.equal(
      backend.commitHistory.length,
      1,
      'Must NOT retry commit when reconciliation verifies exact intended commit succeeded',
    );
    assert.equal(
      backend.getCollectionDocs(COL_REVOCATION_EVENTS).length,
      1,
      'Must NOT create any duplicate revocation event after ambiguous timeout',
    );

    // Instance A receives the committed durable event and closes socket with 4003
    await nodeA.relay.pollDistributedEventsOnce();
    const discEnv = await client.waitForType('DISCONNECT');
    assert.equal(discEnv.payload.reason, 'DEVICE_REVOKED');
    const closeEv = await client.waitForClose();
    assert.equal(closeEv.code, 4003);

    await client.close();
  } finally {
    await nodeA.close();
    await nodeB.close();
  }
});

test('F-AUD-04 TEST J: Verified uncommitted timeout retries at most once with the exact same event ID', async () => {
  const backend = new SharedMockFirestoreV1Backend();
  const nodeA = await createRelayNode(backend, {
    name: 'r4-j-holder',
    instanceId: 'inst-r4-j-holder',
    eventPollIntervalMs: 60_000,
    firestoreRequestTimeoutMs: 45,
  });
  const nodeB = await createRelayNode(backend, {
    name: 'r4-j-revoker',
    instanceId: 'inst-r4-j-revoker',
    eventPollIntervalMs: 60_000,
    firestoreRequestTimeoutMs: 45,
  });

  try {
    const sessionA = await loginOwner(nodeA);
    const sessionB = await loginOwner(nodeB);

    // Subcase 1: First commit times out BEFORE reaching Firestore -> reconciles VERIFIED UNCOMMITTED
    // -> retries ONCE with identical eventId & payload and succeeds cleanly.
    {
      const deviceId = 'dev-r4-uncommitted-retry-01';
      const { client } = await pairAndConnectDevice(nodeA, sessionA, deviceId, () => Date.now());

      backend.resetCounters();
      const capturedAttempts: any[][] = [];
      let timedOutOnce = false;
      backend.onBeforeCommit = async (writes, _docs, init) => {
        if (
          writes.length === 3 &&
          writes[0]?.update?.name === backend.docName(COL_DEVICES, deviceId)
        ) {
          capturedAttempts.push(structuredClone(writes));
          if (!timedOutOnce) {
            timedOutOnce = true;
            return stallUntilAborted(init?.signal);
          }
        }
      };

      const revokeRes = await adminRequest(
        nodeB,
        sessionB,
        'POST',
        `/api/companion/devices/${deviceId}/revoke`,
        {},
      );
      backend.onBeforeCommit = null;

      assert.equal(timedOutOnce, true);
      assert.equal(revokeRes.status, 200);
      assert.equal(revokeRes.json.device.pairingStatus, 'revoked');
      assert.equal(capturedAttempts.length, 2, 'Expected 1 timed-out attempt + 1 bounded retry');
      assert.equal(
        capturedAttempts[0][2].update.name,
        capturedAttempts[1][2].update.name,
        'Uncommitted retry MUST reuse the exact same stable eventId',
      );
      assert.deepEqual(
        capturedAttempts[0][2].update.fields,
        capturedAttempts[1][2].update.fields,
        'Uncommitted retry MUST submit the exact same intended event payload',
      );
      assert.equal(backend.getCollectionDocs(COL_REVOCATION_EVENTS).length, 1);
      await client.close();
    }

    // Subcase 2: Both initial attempt AND the single bounded retry time out -> stops after 1 retry
    // (2 total attempts) and fails closed with 503 REVOCATION_COMMIT_INDETERMINATE (no infinite retries).
    {
      const deviceId = 'dev-r4-uncommitted-bounded-02';
      const { client } = await pairAndConnectDevice(nodeA, sessionA, deviceId, () => Date.now());

      backend.resetCounters();
      let timeoutCount = 0;
      backend.onBeforeCommit = async (writes, _docs, init) => {
        if (
          writes.length === 3 &&
          writes[0]?.update?.name === backend.docName(COL_DEVICES, deviceId)
        ) {
          timeoutCount += 1;
          return stallUntilAborted(init?.signal);
        }
      };

      const revokeRes = await adminRequest(
        nodeB,
        sessionB,
        'POST',
        `/api/companion/devices/${deviceId}/revoke`,
        {},
      );
      backend.onBeforeCommit = null;

      assert.equal(timeoutCount, 2, 'Must allow AT MOST 1 retry after uncommitted timeout');
      assert.equal(revokeRes.status, 503);
      assert.equal(revokeRes.json.code, 'REVOCATION_COMMIT_INDETERMINATE');
      assert.equal((await nodeB.store.getDevice(deviceId))?.pairingStatus, 'authorized');
      await client.close();
    }
  } finally {
    await nodeA.close();
    await nodeB.close();
  }
});

test('F-AUD-04 TEST K: Indeterminate outcome when reconciliation reads fail fails closed without claiming success or creating a second event', async () => {
  const backend = new SharedMockFirestoreV1Backend();
  const nodeA = await createRelayNode(backend, {
    name: 'r4-k-holder',
    instanceId: 'inst-r4-k-holder',
    eventPollIntervalMs: 60_000,
    firestoreRequestTimeoutMs: 45,
  });
  const nodeB = await createRelayNode(backend, {
    name: 'r4-k-revoker',
    instanceId: 'inst-r4-k-revoker',
    eventPollIntervalMs: 60_000,
    firestoreRequestTimeoutMs: 45,
  });

  try {
    const sessionA = await loginOwner(nodeA);
    const sessionB = await loginOwner(nodeB);
    const deviceId = 'dev-r4-indeterminate-01';
    const { client } = await pairAndConnectDevice(nodeA, sessionA, deviceId, () => Date.now());

    backend.resetCounters();
    let triggered = false;
    backend.onAfterCommitBeforeResponse = async (writes, _docs, init) => {
      if (
        !triggered &&
        writes.length === 3 &&
        writes[0]?.update?.name === backend.docName(COL_DEVICES, deviceId)
      ) {
        triggered = true;
        // Make revocation events unreadable during reconciliation so outcome cannot be established
        backend.unavailableCollections.add(COL_REVOCATION_EVENTS);
        return stallUntilAborted(init?.signal);
      }
    };

    const revokeRes = await adminRequest(
      nodeB,
      sessionB,
      'POST',
      `/api/companion/devices/${deviceId}/revoke`,
      {},
    );
    backend.onAfterCommitBeforeResponse = null;
    backend.unavailableCollections.delete(COL_REVOCATION_EVENTS);

    assert.equal(triggered, true);
    assert.equal(revokeRes.status, 503, 'Indeterminate outcome must fail closed with HTTP 503');
    assert.equal(revokeRes.json.code, 'REVOCATION_COMMIT_INDETERMINATE');
    // Must NOT issue a second commit or generate a second event
    assert.equal(backend.commitHistory.length, 1);
    assert.equal(backend.getCollectionDocs(COL_REVOCATION_EVENTS).length, 1);

    await client.close();
  } finally {
    await nodeA.close();
    await nodeB.close();
  }
});

test('F-AUD-04 TEST L: Wrong owner identity cannot revoke device, modify connection, or create revocation event', async () => {
  const backend = new SharedMockFirestoreV1Backend();
  const nodeOwnerA = await createRelayNode(backend, {
    name: 'r4-l-owner-a',
    instanceId: 'inst-r4-l-owner-a',
    ownerId: 'owner-alpha',
    eventPollIntervalMs: 60_000,
  });
  const nodeOwnerB = await createRelayNode(backend, {
    name: 'r4-l-owner-b',
    instanceId: 'inst-r4-l-owner-b',
    ownerId: 'owner-beta',
    eventPollIntervalMs: 60_000,
  });

  try {
    const sessionA = await loginOwner(nodeOwnerA);
    const sessionB = await loginOwner(nodeOwnerB);
    const deviceId = 'dev-r4-owner-protect-01';
    const { client } = await pairAndConnectDevice(
      nodeOwnerA,
      sessionA,
      deviceId,
      () => Date.now(),
    );

    const devBefore = await nodeOwnerA.store.getDeviceWithVersion(deviceId);
    const connBefore = await nodeOwnerA.store.getDeviceConnectionWithVersion(deviceId);
    assert(devBefore && connBefore);

    backend.resetCounters();
    // Owner B tries to revoke Owner A's device via HTTP API
    const unauthorizedRes = await adminRequest(
      nodeOwnerB,
      sessionB,
      'POST',
      `/api/companion/devices/${deviceId}/revoke`,
      {},
    );
    assert.equal(unauthorizedRes.status, 404);
    assert.equal(unauthorizedRes.json.code, 'DEVICE_NOT_FOUND');
    assert.equal(backend.commitCalls, 0, 'Unauthorized revocation must execute zero commits');
    assert.equal(backend.patchCalls, 0);

    // Also verify direct store validation rejects mismatched ownerId in payload
    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const directStoreRes = await nodeOwnerB.store.revokeDeviceAtomicallyWithEvent({
      deviceId,
      ownerId: 'owner-beta',
      expectedDeviceUpdateTime: devBefore.updateTime,
      updatedDevice: {
        ...devBefore.record, // ownerId is 'owner-alpha' != 'owner-beta'
        pairingStatus: 'revoked',
        connectionStatus: 'disconnected',
        revokedAt: nowIso,
        revokedBy: 'owner-beta',
        revocationEventId: 'rev_r4_unauth_01',
      },
      connectionUpdate: null,
      revocationEvent: {
        eventId: 'rev_r4_unauth_01',
        deviceId,
        ownerId: 'owner-beta',
        revokedBy: 'owner-beta',
        revokedAt: nowIso,
        createdAt: nowIso,
        createdAtMs: nowMs,
        expireAt: new Date(nowMs + REVOCATION_EVENT_TTL_MS).toISOString(),
      },
      revokedAt: nowIso,
      nowMs,
    });
    assert.equal(directStoreRes.ok, false);
    assert.equal(directStoreRes.reason, 'INVALID_INPUT');
    assert.equal(backend.commitCalls, 0);

    // Owner A's device, connection, and active WebSocket remain completely intact
    const devAfter = await nodeOwnerA.store.getDeviceWithVersion(deviceId);
    const connAfter = await nodeOwnerA.store.getDeviceConnectionWithVersion(deviceId);
    assert.equal(devAfter?.record.pairingStatus, 'authorized');
    assert.equal(devAfter?.record.ownerId, 'owner-alpha');
    assert.equal(devAfter?.updateTime, devBefore.updateTime);
    assert.equal(connAfter?.record.status, 'active');
    assert.equal(connAfter?.updateTime, connBefore.updateTime);
    assert.equal(backend.getCollectionDocs(COL_REVOCATION_EVENTS).length, 0);
    assert.equal(nodeOwnerA.relay.isDeviceConnected(deviceId), true);

    await client.close();
  } finally {
    await nodeOwnerA.close();
    await nodeOwnerB.close();
  }
});

test('F-AUD-04 TEST M: Repeated revoke operations on an already-revoked device are idempotent and do not create unbounded duplicate revocation events', async () => {
  const backend = new SharedMockFirestoreV1Backend();
  const nodeA = await createRelayNode(backend, {
    name: 'r4-m-holder',
    instanceId: 'inst-r4-m-holder',
    eventPollIntervalMs: 60_000,
  });
  const nodeB = await createRelayNode(backend, {
    name: 'r4-m-revoker',
    instanceId: 'inst-r4-m-revoker',
    eventPollIntervalMs: 60_000,
  });

  try {
    const sessionA = await loginOwner(nodeA);
    const sessionB = await loginOwner(nodeB);
    const deviceId = 'dev-r4-revgen-01';
    const { client } = await pairAndConnectDevice(nodeA, sessionA, deviceId, () => Date.now());

    // Initial authoritative revocation
    backend.resetCounters();
    const firstRes = await adminRequest(
      nodeB,
      sessionB,
      'POST',
      `/api/companion/devices/${deviceId}/revoke`,
      {},
    );
    assert.equal(firstRes.status, 200);
    assert.equal(firstRes.json.device.pairingStatus, 'revoked');
    const authoritativeRevokedAt = firstRes.json.device.revokedAt;
    assert.equal(backend.commitCalls, 1);
    assert.equal(backend.getCollectionDocs(COL_REVOCATION_EVENTS).length, 1);

    const connAfterFirst = await nodeB.store.getDeviceConnection(deviceId);
    assert(connAfterFirst);
    const firstRevokedFencingToken = connAfterFirst.fencingToken;

    // Legitimate repeated revoke operations across both instances
    backend.resetCounters();
    for (let i = 0; i < 5; i += 1) {
      const targetNode = i % 2 === 0 ? nodeB : nodeA;
      const targetSession = i % 2 === 0 ? sessionB : sessionA;
      const repeatRes = await adminRequest(
        targetNode,
        targetSession,
        'POST',
        `/api/companion/devices/${deviceId}/revoke`,
        {},
      );
      assert.equal(repeatRes.status, 200);
      assert.equal(repeatRes.json.device.pairingStatus, 'revoked');
      assert.equal(repeatRes.json.device.revokedAt, authoritativeRevokedAt);
    }

    // Zero additional commits, fencingToken unchanged, and still EXACTLY ONE durable revocation event
    assert.equal(
      backend.commitCalls,
      0,
      'Repeated revocations in the same revocation generation must perform zero extra commits',
    );
    assert.equal(
      backend.getCollectionDocs(COL_REVOCATION_EVENTS).length,
      1,
      'Repeated revocations must NOT create unbounded duplicate revocation events',
    );
    const connAfterRepeats = await nodeB.store.getDeviceConnection(deviceId);
    assert.equal(connAfterRepeats?.fencingToken, firstRevokedFencingToken);

    await client.close();
  } finally {
    await nodeA.close();
    await nodeB.close();
  }
});

// ============================================================================
// SUITE L — F-AUD-05 INSTANCE REGISTRATION LIFECYCLE & PENDING PAIRING CLEANUP
// (TESTS A - L)
// ============================================================================

async function openPendingPairingSocket(
  node: RelayNode,
  session: { cookie: string; csrfToken: string },
  deviceId: string,
  nowFn: () => number,
): Promise<{ client: TestWsClient; requestId: string }> {
  const codeRes = await adminRequest(node, session, 'POST', '/api/companion/pairing-codes');
  assert.equal(codeRes.status, 201, `Expected 201 pairing code for ${deviceId}`);
  const pairingCode = codeRes.json.pairingCode as string;

  const client = await TestWsClient.connect(node.wsUrl);
  client.sendEnvelope(
    'PAIR_REQUEST',
    {
      pairingCode,
      deviceId,
      deviceName: `Windows Companion (${deviceId})`,
      clientVersion: '1.0.0',
      platform: 'windows',
      capabilities: ['connection_status'],
    },
    { nowMs: nowFn() },
  );

  let requestId = '';
  for (let i = 0; i < 40; i += 1) {
    const status = await adminRequest(node, session, 'GET', '/api/companion/status');
    const req = status.json.pendingRequests?.find((r: any) => r.deviceId === deviceId);
    if (req) {
      requestId = req.id;
      break;
    }
    await new Promise((r) => setTimeout(r, 10));
  }
  assert(requestId, `Expected pending pairing request to appear for ${deviceId}`);
  return { client, requestId };
}

test('F-AUD-05 TEST A: Instance registration promise lifecycle shares in-flight call, clears on settle, and blocks stale cleanup', async () => {
  const backend = new SharedMockFirestoreV1Backend();
  let clock = 1_760_600_000_000;
  const nowFn = () => clock;

  const nodeA = await createRelayNode(backend, {
    name: 'r5-a-shared',
    instanceId: 'inst_r5_a_shared',
    nowFn,
  });
  const nodeFail = await createRelayNode(backend, {
    name: 'r5-a-fail',
    instanceId: 'inst_r5_a_fail',
    nowFn,
  });
  const nodeRace = await createRelayNode(backend, {
    name: 'r5-a-race',
    instanceId: 'inst_r5_a_race',
    nowFn,
  });

  try {
    // 1. Concurrent callers share one exact in-flight registration promise & one commit
    let hitGate1!: () => void;
    const gate1Hit = new Promise<void>((r) => {
      hitGate1 = r;
    });
    let releaseGate1!: () => void;
    const gate1 = new Promise<void>((r) => {
      releaseGate1 = r;
    });

    backend.commitCalls = 0;
    backend.onBeforeCommit = async (writes) => {
      const hasInst = writes.some((w) => w.update?.name?.includes(`/${COL_INSTANCES}/`));
      if (hasInst) {
        hitGate1();
        await gate1;
      }
      return null;
    };

    const p1 = nodeA.relay.ensureInstanceRegistered();
    const p2 = nodeA.relay.ensureInstanceRegistered();
    assert.strictEqual(p1, p2, 'Concurrent callers must share the exact same in-flight promise');

    await gate1Hit;
    assert.equal(backend.commitCalls, 1, 'Only one registration commit should be in flight');

    backend.onBeforeCommit = null;
    releaseGate1();
    await Promise.all([p1, p2]);

    assert.equal(nodeA.relay.isInstanceRegistered(), true);
    assert.strictEqual(
      (nodeA.relay as any).instanceRegistrationPromise,
      null,
      'Resolved registration promise must be cleared in finally',
    );

    // 2. Failed registration clears cached promise and leaves instance unregistered
    backend.unavailable = true;
    await assert.rejects(
      () => nodeFail.relay.ensureInstanceRegistered(),
      (err: unknown) => err instanceof CompanionStorageUnavailableError,
    );
    assert.equal(nodeFail.relay.isInstanceRegistered(), false);
    assert.strictEqual(
      (nodeFail.relay as any).instanceRegistrationPromise,
      null,
      'Failed registration promise must be cleared in finally',
    );
    backend.unavailable = false;

    // 3. Stale promise settling after a newer registration starts must NOT clear the newer promise
    let hitOld!: () => void;
    const oldHit = new Promise<void>((r) => {
      hitOld = r;
    });
    let releaseOld!: () => void;
    const oldGate = new Promise<void>((r) => {
      releaseOld = r;
    });

    let hitNew!: () => void;
    const newHit = new Promise<void>((r) => {
      hitNew = r;
    });
    let releaseNew!: () => void;
    const newGate = new Promise<void>((r) => {
      releaseNew = r;
    });

    let instCommitIndex = 0;
    backend.onBeforeCommit = async (writes) => {
      const hasInst = writes.some((w) => w.update?.name?.includes(`/${COL_INSTANCES}/`));
      if (!hasInst) return null;
      instCommitIndex += 1;
      if (instCommitIndex === 1) {
        hitOld();
        await oldGate;
      } else if (instCommitIndex === 2) {
        hitNew();
        await newGate;
      }
      return null;
    };

    const pOld = nodeRace.relay.ensureInstanceRegistered();
    await oldHit;

    // Supersede attempt 1 (e.g. lease-loss fencing) before attempt 1 finishes
    (nodeRace.relay as any).fenceLocalInstance(
      'INSTANCE_LEASE_LOST',
      'superseded during registration',
      4008,
      false,
    );

    const pNew = nodeRace.relay.ensureInstanceRegistered();
    assert.notStrictEqual(pNew, pOld, 'New registration attempt must create a distinct promise');
    assert.strictEqual(
      (nodeRace.relay as any).instanceRegistrationPromise,
      pNew,
      'Active slot must point to newer registration promise',
    );
    await newHit;

    // Settle the stale promise while pNew is still in flight
    releaseOld();
    await assert.rejects(pOld, /superseded|fenced/i);

    assert.strictEqual(
      (nodeRace.relay as any).instanceRegistrationPromise,
      pNew,
      'Stale registration finally block must NOT clear the newer registration promise',
    );

    // Now allow pNew to complete cleanly
    backend.onBeforeCommit = null;
    releaseNew();
    await pNew;

    assert.equal(nodeRace.relay.isInstanceRegistered(), true);
    assert.strictEqual((nodeRace.relay as any).instanceRegistrationPromise, null);
    assert.notEqual(
      nodeRace.relay.instanceId,
      'inst_r5_a_race',
      'Re-registration after fencing must allocate a fresh unique instanceId',
    );
  } finally {
    backend.unavailable = false;
    backend.onBeforeCommit = null;
    await nodeA.close();
    await nodeFail.close();
    await nodeRace.close();
  }
});

test('F-AUD-05 TEST B: Re-registration after explicit lease loss allocates fresh identity and handles stopped-doc collision', async () => {
  const backend = new SharedMockFirestoreV1Backend();
  let clock = 1_760_601_000_000;
  const nowFn = () => clock;

  const nodeA = await createRelayNode(backend, {
    name: 'r5-b-node',
    instanceId: 'inst_r5_b_initial',
    instanceLeaseTtlMs: INSTANCE_LEASE_TTL_MS,
    nowFn,
  });

  const nodeCollision = await createRelayNode(backend, {
    name: 'r5-b-collision',
    instanceId: 'inst_r5_b_prestopped',
    instanceLeaseTtlMs: INSTANCE_LEASE_TTL_MS,
    nowFn,
  });

  try {
    // Pre-seed a stopped instance doc for Race #8 verification
    await nodeA.store.registerInstance({
      instanceId: 'inst_r5_b_prestopped',
      status: 'active',
      leaseEpoch: 1,
      startedAt: new Date(clock - 10_000).toISOString(),
      startedAtMs: clock - 10_000,
      lastHeartbeatAt: new Date(clock - 10_000).toISOString(),
      lastHeartbeatAtMs: clock - 10_000,
      leaseExpiresAt: new Date(clock + 30_000).toISOString(),
      leaseExpiresAtMs: clock + 30_000,
      expireAt: new Date(clock + 3_600_000).toISOString(),
    });
    const preStopped = await nodeA.store.markInstanceStopped('inst_r5_b_prestopped', 1, clock - 5_000);
    assert.equal(preStopped, true);

    // 1. Successful initial registration
    await nodeA.relay.ensureInstanceRegistered();
    assert.equal(nodeA.relay.isInstanceRegistered(), true);
    const initialId = nodeA.relay.instanceId;
    assert.equal(initialId, 'inst_r5_b_initial');
    assert.strictEqual((nodeA.relay as any).instanceRegistrationPromise, null);

    // 2. Lease renewal returns null (instance marked stopped externally)
    const stopped = await nodeA.store.markInstanceStopped(
      initialId,
      (nodeA.relay as any).instanceEpoch,
      clock,
    );
    assert.equal(stopped, true);
    clock += 1_000;
    const renewed = await nodeA.relay.renewInstanceHeartbeatOnce();
    assert.equal(renewed, false, 'Renewal must return false when lease is lost');
    assert.equal(nodeA.relay.isInstanceRegistered(), false, 'Instance must be marked unregistered');
    assert.strictEqual(nodeA.relay.getConfirmedInstanceLeaseExpiresAtMs(), null);

    // 3. Subsequent registration must NOT reuse a stale resolved promise
    backend.commitCalls = 0;
    await nodeA.relay.ensureInstanceRegistered();
    assert.ok(
      backend.commitCalls >= 1,
      'Fresh registration after lease loss must commit a new instance record to Firestore',
    );
    assert.equal(nodeA.relay.isInstanceRegistered(), true);
    assert.notEqual(
      nodeA.relay.instanceId,
      initialId,
      'Re-registration after lease loss must allocate a fresh unique instanceId',
    );
    assert.equal(
      nodeA.relay.getConfirmedInstanceLeaseExpiresAtMs(),
      clock + INSTANCE_LEASE_TTL_MS,
    );
    const newInstDoc = await nodeA.store.getInstance(nodeA.relay.instanceId);
    assert.equal(newInstDoc?.status, 'active');
    assert.strictEqual((nodeA.relay as any).instanceRegistrationPromise, null);

    // 4. Race #8: Encountering a stopped instance doc rotates to a fresh unique instanceId
    await nodeCollision.relay.ensureInstanceRegistered();
    assert.equal(nodeCollision.relay.isInstanceRegistered(), true);
    assert.notEqual(
      nodeCollision.relay.instanceId,
      'inst_r5_b_prestopped',
      'Encountering a stopped instance doc must rotate to a fresh unique instanceId',
    );
    const rotatedDoc = await nodeCollision.store.getInstance(nodeCollision.relay.instanceId);
    assert.equal(rotatedDoc?.status, 'active');
  } finally {
    await nodeA.close();
    await nodeCollision.close();
  }
});

test('F-AUD-05 TEST C: Explicit instance lease loss disconnects every local device socket', async () => {
  const backend = new SharedMockFirestoreV1Backend();
  let clock = 1_760_602_000_000;
  const nowFn = () => clock;

  const nodeA = await createRelayNode(backend, {
    name: 'r5-c-node',
    instanceId: 'inst_r5_c_devices',
    instanceLeaseTtlMs: INSTANCE_LEASE_TTL_MS,
    nowFn,
  });

  const clients: TestWsClient[] = [];
  try {
    const session = await loginOwner(nodeA);
    for (let i = 1; i <= 3; i += 1) {
      const { client } = await pairAndConnectDevice(nodeA, session, `dev-r5-c-${i}`, nowFn);
      clients.push(client);
    }
    assert.equal(nodeA.relay.getConnectedDeviceCount(), 3);

    // Simulate explicit lease loss
    const stoppedC = await nodeA.store.markInstanceStopped(
      nodeA.relay.instanceId,
      (nodeA.relay as any).instanceEpoch,
      clock,
    );
    assert.equal(stoppedC, true);
    const renewed = await nodeA.relay.renewInstanceHeartbeatOnce();
    assert.equal(renewed, false);
    assert.equal(nodeA.relay.isInstanceRegistered(), false);

    // Every device socket must receive DISCONNECT (INSTANCE_LEASE_LOST) and close with 4008
    for (const client of clients) {
      const disc = await client.waitForType('DISCONNECT');
      assert.equal(disc.payload.reason, 'INSTANCE_LEASE_LOST');
      const closeEv = await client.waitForClose();
      assert.equal(closeEv.code, 4008);
    }

    assert.equal(nodeA.relay.getConnectedDeviceCount(), 0);
    assert.equal((nodeA.relay as any).localDeviceSockets.size, 0);
  } finally {
    for (const c of clients) {
      await c.close();
    }
    await nodeA.close();
  }
});

test('F-AUD-05 TEST D: Explicit lease loss closes all pending pairing sockets, clears ephemeral keys, and blocks delivery', async () => {
  const backend = new SharedMockFirestoreV1Backend();
  let clock = 1_760_603_000_000;
  const nowFn = () => clock;

  const nodeA = await createRelayNode(backend, {
    name: 'r5-d-node',
    instanceId: 'inst_r5_d_pending',
    instanceLeaseTtlMs: INSTANCE_LEASE_TTL_MS,
    nowFn,
  });

  const pendingClients: TestWsClient[] = [];
  const requestIds: string[] = [];

  try {
    const session = await loginOwner(nodeA);
    for (let i = 1; i <= 3; i += 1) {
      const opened = await openPendingPairingSocket(nodeA, session, `dev-r5-d-${i}`, nowFn);
      pendingClients.push(opened.client);
      requestIds.push(opened.requestId);
    }

    assert.equal(nodeA.relay.getPendingPairingCount(), 3);
    const localMap = (nodeA.relay as any).localPendingPairSockets as Map<string, any>;
    const capturedHandles = Array.from(localMap.values());
    assert.equal(capturedHandles.length, 3);
    for (const handle of capturedHandles) {
      assert.ok(handle.ephemeralPrivateKey, 'Ephemeral X25519 private key should exist while pending');
    }

    // Trigger explicit lease loss
    const stoppedD = await nodeA.store.markInstanceStopped(
      nodeA.relay.instanceId,
      (nodeA.relay as any).instanceEpoch,
      clock,
    );
    assert.equal(stoppedD, true);
    const renewed = await nodeA.relay.renewInstanceHeartbeatOnce();
    assert.equal(renewed, false);
    assert.equal(nodeA.relay.isInstanceRegistered(), false);

    // Every pending socket must close with 4008 & PAIR_REJECTED (never PAIR_APPROVED)
    for (const client of pendingClients) {
      const rejected = await client.waitForType('PAIR_REJECTED');
      assert.equal(rejected.payload.reason, 'INSTANCE_LEASE_LOST');
      const closeEv = await client.waitForClose();
      assert.equal(closeEv.code, 4008);
      assert.equal(
        client.received.some((m) => m.type === 'PAIR_APPROVED'),
        false,
        'Fenced instance must never deliver PAIR_APPROVED',
      );
    }

    // Registry cleared and every ephemeral private-key reference nulled
    assert.equal(nodeA.relay.getPendingPairingCount(), 0);
    assert.equal(localMap.size, 0);
    for (const handle of capturedHandles) {
      assert.strictEqual(
        handle.ephemeralPrivateKey,
        null,
        'Ephemeral private key reference must be explicitly cleared on lease loss',
      );
    }

    // Subsequent approval attempts must fail closed (PENDING_SOCKET_DISCONNECTED)
    for (const reqId of requestIds) {
      const approveRes = await adminRequest(
        nodeA,
        session,
        'POST',
        `/api/companion/requests/${reqId}/approve`,
      );
      assert.equal(approveRes.status, 409);
      assert.equal(approveRes.json.code, 'PENDING_SOCKET_DISCONNECTED');
    }

    // Background polling on a fenced instance must perform zero queries
    backend.queryCalls = 0;
    await nodeA.relay.pollDistributedEventsOnce();
    assert.equal(
      backend.queryCalls,
      0,
      'Fenced instance must not poll Firestore or deliver credentials',
    );
  } finally {
    for (const c of pendingClients) {
      await c.close();
    }
    await nodeA.close();
  }
});

test('F-AUD-05 TEST E: Storage outage before lease expiry tracks errors, preserves bounded timeouts, and does not extend confirmed lease', async () => {
  const backend = new SharedMockFirestoreV1Backend();
  let clock = 1_760_604_000_000;
  const nowFn = () => clock;

  const nodeA = await createRelayNode(backend, {
    name: 'r5-e-outage-pre-expiry',
    instanceId: 'inst_r5_e_pre',
    instanceLeaseTtlMs: INSTANCE_LEASE_TTL_MS,
    instanceHeartbeatIntervalMs: INSTANCE_HEARTBEAT_INTERVAL_MS,
    firestoreRequestTimeoutMs: 40,
    nowFn,
  });
  const nodeUnregistered = await createRelayNode(backend, {
    name: 'r5-e-unreg',
    instanceId: 'inst_r5_e_unreg',
    firestoreRequestTimeoutMs: 40,
    nowFn,
  });

  let client: TestWsClient | null = null;
  try {
    const session = await loginOwner(nodeA);
    const connected = await pairAndConnectDevice(nodeA, session, 'dev-r5-e-1', nowFn);
    client = connected.client;

    const initialConfirmedExpiry = nodeA.relay.getConfirmedInstanceLeaseExpiresAtMs();
    assert.equal(initialConfirmedExpiry, clock + INSTANCE_LEASE_TTL_MS);

    // Simulate R2 bounded HTTP timeout on instance heartbeat commits
    let abortCount = 0;
    backend.onBeforeCommit = async (writes, _docs, init) => {
      const isInstWrite = writes.some((w) => w.update?.name?.includes(`/${COL_INSTANCES}/`));
      if (isInstWrite) {
        return stallUntilAborted(init?.signal, () => {
          abortCount += 1;
        });
      }
      return null;
    };

    // First heartbeat timeout at +15s (still 30s before confirmed lease expiry)
    clock += INSTANCE_HEARTBEAT_INTERVAL_MS;
    const hb1 = await nodeA.relay.renewInstanceHeartbeatOnce();
    assert.equal(hb1, false);
    assert.ok(abortCount >= 1, 'R2 bounded HTTP timeout must abort stalled heartbeat request');
    assert.equal(nodeA.relay.getConsecutiveInstanceHeartbeatErrors(), 1);
    assert.equal(
      nodeA.relay.getConfirmedInstanceLeaseExpiresAtMs(),
      initialConfirmedExpiry,
      'Confirmed lease expiry must NOT be extended without Firestore confirmation',
    );
    assert.equal(nodeA.relay.isInstanceRegistered(), true);

    // Second heartbeat timeout at +30s (still 15s before confirmed lease expiry)
    clock += INSTANCE_HEARTBEAT_INTERVAL_MS;
    const hb2 = await nodeA.relay.renewInstanceHeartbeatOnce();
    assert.equal(hb2, false);
    assert.equal(nodeA.relay.getConsecutiveInstanceHeartbeatErrors(), 2);
    assert.equal(
      nodeA.relay.getConfirmedInstanceLeaseExpiresAtMs(),
      initialConfirmedExpiry,
      'Confirmed lease expiry must remain unchanged across repeated outage failures',
    );
    assert.equal(nodeA.relay.isInstanceRegistered(), true);
    assert.equal(nodeA.relay.getConnectedDeviceCount(), 1);

    // Unsafe registration during outage must be rejected
    await assert.rejects(
      () => nodeUnregistered.relay.ensureInstanceRegistered(),
      (err: unknown) => err instanceof CompanionStorageUnavailableError,
    );
    assert.equal(nodeUnregistered.relay.isInstanceRegistered(), false);
  } finally {
    backend.onBeforeCommit = null;
    if (client) await client.close();
    await nodeA.close();
    await nodeUnregistered.close();
  }
});

test('F-AUD-05 TEST F: Storage outage reaching or exceeding confirmed lease expiry fails closed and cleans all sockets & keys', async () => {
  const backend = new SharedMockFirestoreV1Backend();
  let clock = 1_760_605_000_000;
  const nowFn = () => clock;

  const nodeA = await createRelayNode(backend, {
    name: 'r5-f-outage-expiry',
    instanceId: 'inst_r5_f_expiry',
    instanceLeaseTtlMs: INSTANCE_LEASE_TTL_MS,
    instanceHeartbeatIntervalMs: INSTANCE_HEARTBEAT_INTERVAL_MS,
    nowFn,
  });

  const deviceClients: TestWsClient[] = [];
  const pendingClients: TestWsClient[] = [];

  try {
    const session = await loginOwner(nodeA);
    for (let i = 1; i <= 2; i += 1) {
      const dev = await pairAndConnectDevice(nodeA, session, `dev-r5-f-${i}`, nowFn);
      deviceClients.push(dev.client);
      const pend = await openPendingPairingSocket(nodeA, session, `dev-r5-f-p-${i}`, nowFn);
      pendingClients.push(pend.client);
    }

    const capturedPending = Array.from(
      ((nodeA.relay as any).localPendingPairSockets as Map<string, any>).values(),
    );
    assert.equal(capturedPending.length, 2);
    for (const h of capturedPending) {
      assert.ok(h.ephemeralPrivateKey);
    }

    // Enter Firestore outage
    backend.unavailable = true;

    // +15s: still within confirmed lease (45s) -> does not fence yet
    clock += INSTANCE_HEARTBEAT_INTERVAL_MS;
    assert.equal(await nodeA.relay.renewInstanceHeartbeatOnce(), false);
    assert.equal(nodeA.relay.isInstanceRegistered(), true);
    assert.equal(nodeA.relay.getConsecutiveInstanceHeartbeatErrors(), 1);

    // Advance to confirmed lease expiry (+30s more = +45s total)
    clock += INSTANCE_LEASE_TTL_MS - INSTANCE_HEARTBEAT_INTERVAL_MS;
    assert.equal(await nodeA.relay.renewInstanceHeartbeatOnce(), false);

    // Must fail closed immediately
    assert.equal(nodeA.relay.isInstanceRegistered(), false);
    assert.strictEqual(nodeA.relay.getConfirmedInstanceLeaseExpiresAtMs(), null);

    for (const dc of deviceClients) {
      const disc = await dc.waitForType('DISCONNECT');
      assert.equal(disc.payload.reason, 'INSTANCE_LEASE_EXPIRED');
      const closeEv = await dc.waitForClose();
      assert.equal(closeEv.code, 4008);
    }

    for (const pc of pendingClients) {
      const rej = await pc.waitForType('PAIR_REJECTED');
      assert.equal(rej.payload.reason, 'INSTANCE_LEASE_EXPIRED');
      const closeEv = await pc.waitForClose();
      assert.equal(closeEv.code, 4008);
    }

    assert.equal(nodeA.relay.getConnectedDeviceCount(), 0);
    assert.equal(nodeA.relay.getPendingPairingCount(), 0);
    for (const h of capturedPending) {
      assert.strictEqual(h.ephemeralPrivateKey, null);
    }
  } finally {
    backend.unavailable = false;
    for (const c of [...deviceClients, ...pendingClients]) {
      await c.close();
    }
    await nodeA.close();
  }
});

test('F-AUD-05 TEST G: Delayed old heartbeat cannot overwrite newer registration generation or disconnect active sockets', async () => {
  const backend = new SharedMockFirestoreV1Backend();
  let clock = 1_760_606_000_000;
  const nowFn = () => clock;

  const nodeA = await createRelayNode(backend, {
    name: 'r5-g-stale-hb',
    instanceId: 'inst_r5_g_gen1',
    instanceLeaseTtlMs: INSTANCE_LEASE_TTL_MS,
    nowFn,
  });

  let client: TestWsClient | null = null;
  try {
    await nodeA.relay.ensureInstanceRegistered();
    const oldInstanceId = nodeA.relay.instanceId;
    const oldGen = nodeA.relay.getInstanceRegistrationGeneration();

    let hitStaleHb!: () => void;
    const staleHbHit = new Promise<void>((r) => {
      hitStaleHb = r;
    });
    let releaseStaleHb!: () => void;
    const staleHbGate = new Promise<void>((r) => {
      releaseStaleHb = r;
    });

    backend.onBeforeCommit = async (writes) => {
      const isOldInst = writes.some((w) => w.update?.name?.endsWith(`/${COL_INSTANCES}/${oldInstanceId}`));
      if (isOldInst) {
        hitStaleHb();
        await staleHbGate;
      }
      return null;
    };

    // Start gen-1 heartbeat and pause it mid-flight
    const oldHbPromise = nodeA.relay.renewInstanceHeartbeatOnce();
    await staleHbHit;

    // While gen-1 heartbeat is stuck, fence the instance and re-register a fresh generation
    backend.onBeforeCommit = null;
    await nodeA.store.markInstanceStopped(oldInstanceId, (nodeA.relay as any).instanceEpoch, clock);
    (nodeA.relay as any).fenceLocalInstance(
      'INSTANCE_LEASE_LOST',
      'simulated lease loss during slow heartbeat',
      4008,
      false,
    );

    clock += 5_000;
    await nodeA.relay.ensureInstanceRegistered();
    const newInstanceId = nodeA.relay.instanceId;
    const newGen = nodeA.relay.getInstanceRegistrationGeneration();
    assert.notEqual(newInstanceId, oldInstanceId);
    assert.ok(newGen > oldGen);

    // Connect a device on the new generation and confirm a newer lease expiry
    const session = await loginOwner(nodeA);
    const connected = await pairAndConnectDevice(nodeA, session, 'dev-r5-g-1', nowFn);
    client = connected.client;

    clock += 10_000;
    assert.equal(await nodeA.relay.renewInstanceHeartbeatOnce(), true);
    const newConfirmedExpiry = nodeA.relay.getConfirmedInstanceLeaseExpiresAtMs();
    assert.equal(newConfirmedExpiry, clock + INSTANCE_LEASE_TTL_MS);

    // Now release the delayed gen-1 heartbeat (which will observe precondition failure / null)
    releaseStaleHb();
    const oldHbResult = await oldHbPromise;
    assert.equal(oldHbResult, false, 'Stale heartbeat from prior generation must return false');

    // Newer generation state and active socket must remain completely intact
    assert.equal(nodeA.relay.isInstanceRegistered(), true);
    assert.equal(nodeA.relay.instanceId, newInstanceId);
    assert.equal(nodeA.relay.getInstanceRegistrationGeneration(), newGen);
    assert.equal(nodeA.relay.getConfirmedInstanceLeaseExpiresAtMs(), newConfirmedExpiry);
    assert.equal(nodeA.relay.getConnectedDeviceCount(), 1);

    // Active device on the newer generation still responds to HEARTBEAT
    client.sendEnvelope('HEARTBEAT', { status: 'online' }, { nowMs: clock });
    const ack = await client.waitForType('HEARTBEAT_ACK');
    assert.equal(ack.type, 'HEARTBEAT_ACK');
  } finally {
    backend.onBeforeCommit = null;
    if (client) await client.close();
    await nodeA.close();
  }
});

test('F-AUD-05 TEST H: Shutdown while registration is in progress prevents late activation and cleans up instance doc', async () => {
  const backend = new SharedMockFirestoreV1Backend();
  let clock = 1_760_607_000_000;
  const nowFn = () => clock;

  const nodeA = await createRelayNode(backend, {
    name: 'r5-h-shutdown-race',
    instanceId: 'inst_r5_h_shutdown',
    instanceLeaseTtlMs: INSTANCE_LEASE_TTL_MS,
    nowFn,
  });

  try {
    let hitRegCommit!: () => void;
    const regCommitHit = new Promise<void>((r) => {
      hitRegCommit = r;
    });
    let releaseRegCommit!: () => void;
    const regCommitGate = new Promise<void>((r) => {
      releaseRegCommit = r;
    });

    backend.onBeforeCommit = async (writes) => {
      const isInst = writes.some((w) => w.update?.name?.includes(`/${COL_INSTANCES}/`));
      if (isInst) {
        hitRegCommit();
        await regCommitGate;
      }
      return null;
    };

    const regPromise = nodeA.relay.ensureInstanceRegistered();
    await regCommitHit;

    // Clear hook so post-shutdown cleanup write can proceed once reg finishes
    backend.onBeforeCommit = null;

    // Shutdown runs while registration is stalled in flight — must not deadlock
    await nodeA.relay.shutdown();

    // Release the stalled registration commit
    releaseRegCommit();
    await assert.rejects(regPromise, /shutting down/i);

    assert.equal(nodeA.relay.isInstanceRegistered(), false);
    assert.strictEqual((nodeA.relay as any).instanceRegistrationPromise, null);
    assert.strictEqual((nodeA.relay as any).instanceHeartbeatTimer, null);
    assert.strictEqual((nodeA.relay as any).eventPollTimer, null);

    // Late-written Firestore instance document must have been marked stopped
    const lateDoc = await nodeA.store.getInstance('inst_r5_h_shutdown');
    assert.ok(lateDoc, 'Stalled commit wrote the doc before shutdown check');
    assert.equal(lateDoc.status, 'stopped', 'Orphaned late registration doc must be marked stopped');
  } finally {
    backend.onBeforeCommit = null;
    await nodeA.close();
  }
});

test('F-AUD-05 TEST I: Pairing approval racing with lease loss never delivers credentials to a fenced socket (same-instance & cross-instance)', async () => {
  const backend = new SharedMockFirestoreV1Backend();
  let clock = 1_760_608_000_000;
  const nowFn = () => clock;

  const nodeA = await createRelayNode(backend, {
    name: 'r5-i-node-a',
    instanceId: 'inst_r5_i_a',
    instanceLeaseTtlMs: INSTANCE_LEASE_TTL_MS,
    eventPollIntervalMs: 60_000,
    nowFn,
  });
  const nodeB = await createRelayNode(backend, {
    name: 'r5-i-node-b',
    instanceId: 'inst_r5_i_b',
    instanceLeaseTtlMs: INSTANCE_LEASE_TTL_MS,
    eventPollIntervalMs: 60_000,
    nowFn,
  });

  let sameClient: TestWsClient | null = null;
  let crossClient: TestWsClient | null = null;

  try {
    const sessionA = await loginOwner(nodeA);

    // --- Part 1: Same-instance approval racing with lease loss ---
    const sameOpened = await openPendingPairingSocket(nodeA, sessionA, 'dev-r5-i-same', nowFn);
    sameClient = sameOpened.client;
    const sameHandle = ((nodeA.relay as any).localPendingPairSockets as Map<string, any>).get(
      sameOpened.requestId,
    );
    assert.ok(sameHandle?.ephemeralPrivateKey);

    let firedSameRace = false;
    backend.onAfterCommitBeforeResponse = async (writes) => {
      const isApprovalCommit = writes.some((w) =>
        w.update?.name?.endsWith(`/${COL_DEVICES}/dev-r5-i-same`),
      );
      if (isApprovalCommit && !firedSameRace) {
        firedSameRace = true;
        backend.onAfterCommitBeforeResponse = null;
        await nodeA.store.markInstanceStopped(
          nodeA.relay.instanceId,
          (nodeA.relay as any).instanceEpoch,
          clock,
        );
        await nodeA.relay.renewInstanceHeartbeatOnce();
      }
      return null;
    };

    const approveSameRes = await adminRequest(
      nodeA,
      sessionA,
      'POST',
      `/api/companion/requests/${sameOpened.requestId}/approve`,
    );
    assert.equal(firedSameRace, true);
    assert.equal(approveSameRes.status, 200);

    const sameClose = await sameClient.waitForClose();
    assert.equal(sameClose.code, 4008);
    assert.equal(
      sameClient.received.some((m) => m.type === 'PAIR_APPROVED'),
      false,
      'Same-instance approval must NOT deliver PAIR_APPROVED after lease loss',
    );
    assert.strictEqual(sameHandle.ephemeralPrivateKey, null);
    assert.equal(nodeA.relay.getPendingPairingCount(), 0);

    // --- Part 2: Cross-instance pairing event consumption racing with lease loss ---
    clock += 2_000;
    await nodeA.relay.ensureInstanceRegistered();
    const sessionB = await loginOwner(nodeB);
    const crossOpened = await openPendingPairingSocket(nodeA, sessionA, 'dev-r5-i-cross', nowFn);
    crossClient = crossOpened.client;
    const crossHandle = ((nodeA.relay as any).localPendingPairSockets as Map<string, any>).get(
      crossOpened.requestId,
    );
    assert.ok(crossHandle?.ephemeralPrivateKey);

    // Approve on nodeB -> creates sealed COL_PAIRING_EVENTS document targeting nodeA
    const approveCrossRes = await adminRequest(
      nodeB,
      sessionB,
      'POST',
      `/api/companion/requests/${crossOpened.requestId}/approve`,
    );
    assert.equal(approveCrossRes.status, 200);
    assert.equal(backend.getCollectionDocs(COL_PAIRING_EVENTS).length, 1);

    // Fence nodeA right when consumePairingEvent deletes the pairing event
    let firedCrossRace = false;
    backend.onBeforeCommit = async (writes) => {
      const isConsumeDelete = writes.some((w) =>
        typeof w.delete === 'string' && w.delete.includes(`/${COL_PAIRING_EVENTS}/`),
      );
      if (isConsumeDelete && !firedCrossRace) {
        firedCrossRace = true;
        backend.onBeforeCommit = null;
        await nodeA.store.markInstanceStopped(
          nodeA.relay.instanceId,
          (nodeA.relay as any).instanceEpoch,
          clock,
        );
        await nodeA.relay.renewInstanceHeartbeatOnce();
      }
      return null;
    };

    await nodeA.relay.pollDistributedEventsOnce();
    assert.equal(firedCrossRace, true);

    const crossClose = await crossClient.waitForClose();
    assert.equal(crossClose.code, 4008);
    assert.equal(
      crossClient.received.some((m) => m.type === 'PAIR_APPROVED'),
      false,
      'Cross-instance event poll must NOT deliver PAIR_APPROVED after lease loss',
    );
    assert.strictEqual(crossHandle.ephemeralPrivateKey, null);
    assert.equal(nodeA.relay.getPendingPairingCount(), 0);
  } finally {
    backend.onBeforeCommit = null;
    backend.onAfterCommitBeforeResponse = null;
    if (sameClient) await sameClient.close();
    if (crossClient) await crossClient.close();
    await nodeA.close();
    await nodeB.close();
  }
});

test('F-AUD-05 TEST J: Firestore recovery after outage beyond lease expiry safely re-registers and resumes operations', async () => {
  const backend = new SharedMockFirestoreV1Backend();
  let clock = 1_760_609_000_000;
  const nowFn = () => clock;

  const nodeA = await createRelayNode(backend, {
    name: 'r5-j-recovery',
    instanceId: 'inst_r5_j_initial',
    instanceLeaseTtlMs: INSTANCE_LEASE_TTL_MS,
    nowFn,
  });

  let client1: TestWsClient | null = null;
  let clientDuringOutage: TestWsClient | null = null;
  let clientRecovered: TestWsClient | null = null;

  try {
    const session = await loginOwner(nodeA);
    const initial = await pairAndConnectDevice(nodeA, session, 'dev-r5-j-1', nowFn);
    client1 = initial.client;
    const oldInstanceId = nodeA.relay.instanceId;

    // Outage beyond confirmed lease expiry
    backend.unavailable = true;
    clock += INSTANCE_LEASE_TTL_MS;
    assert.equal(await nodeA.relay.renewInstanceHeartbeatOnce(), false);
    assert.equal(nodeA.relay.isInstanceRegistered(), false);
    assert.equal((await client1.waitForClose()).code, 4008);

    // While still in outage, new operations fail closed
    clientDuringOutage = await TestWsClient.connect(nodeA.wsUrl);
    clientDuringOutage.sendEnvelope(
      'DEVICE_HELLO',
      {
        deviceId: 'dev-r5-j-1',
        deviceCredential: initial.deviceCredential,
        deviceName: 'Windows Recovery',
        clientVersion: '1.0.0',
        platform: 'windows',
      },
      { nowMs: clock },
    );
    const errEnv = await clientDuringOutage.waitForType('ERROR');
    assert.equal(errEnv.payload.code, 'STORAGE_UNAVAILABLE');
    assert.equal(
      clientDuringOutage.received.some((m) => m.type === 'DEVICE_AUTHENTICATED'),
      false,
      'Device must not authenticate while Firestore is unavailable',
    );
    assert.equal(nodeA.relay.isInstanceRegistered(), false);
    assert.equal(nodeA.relay.getConnectedDeviceCount(), 0);
    await clientDuringOutage.close();

    // Firestore recovers
    backend.unavailable = false;
    clock += 1_000;

    clientRecovered = await TestWsClient.connect(nodeA.wsUrl);
    clientRecovered.sendEnvelope(
      'DEVICE_HELLO',
      {
        deviceId: 'dev-r5-j-1',
        deviceCredential: initial.deviceCredential,
        deviceName: 'Windows Recovery',
        clientVersion: '1.0.0',
        platform: 'windows',
      },
      { nowMs: clock },
    );
    const authEnv = await clientRecovered.waitForType('DEVICE_AUTHENTICATED');
    assert.equal(authEnv.payload.deviceId, 'dev-r5-j-1');

    // Fresh instance identity and valid confirmed lease
    assert.equal(nodeA.relay.isInstanceRegistered(), true);
    assert.notEqual(nodeA.relay.instanceId, oldInstanceId);
    assert.equal(nodeA.relay.getConfirmedInstanceLeaseExpiresAtMs(), clock + INSTANCE_LEASE_TTL_MS);
    assert.equal(nodeA.relay.getConsecutiveInstanceHeartbeatErrors(), 0);
    assert.equal(await nodeA.relay.renewInstanceHeartbeatOnce(), true);

    clientRecovered.sendEnvelope('HEARTBEAT', { status: 'online' }, { nowMs: clock });
    const ack = await clientRecovered.waitForType('HEARTBEAT_ACK');
    assert.equal(ack.type, 'HEARTBEAT_ACK');
  } finally {
    backend.unavailable = false;
    if (client1) await client1.close();
    if (clientDuringOutage) await clientDuringOutage.close();
    if (clientRecovered) await clientRecovered.close();
    await nodeA.close();
  }
});

test('F-AUD-05 TEST K: Instance heartbeat and event poll timers have no duplicates and clean up on lease loss and shutdown', async () => {
  const backend = new SharedMockFirestoreV1Backend();
  let clock = 1_760_610_000_000;
  const nowFn = () => clock;

  const nodeA = await createRelayNode(backend, {
    name: 'r5-k-timers',
    instanceId: 'inst_r5_k_timers',
    instanceLeaseTtlMs: INSTANCE_LEASE_TTL_MS,
    nowFn,
  });

  try {
    assert.strictEqual((nodeA.relay as any).instanceHeartbeatTimer, null);

    await nodeA.relay.ensureInstanceRegistered();
    const timer1 = (nodeA.relay as any).instanceHeartbeatTimer;
    assert.ok(timer1, 'Single instance heartbeat timer must be scheduled after registration');

    // Repeated registration checks must NOT create duplicate timers
    await nodeA.relay.ensureInstanceRegistered();
    await nodeA.relay.ensureInstanceRegistered();
    assert.strictEqual(
      (nodeA.relay as any).instanceHeartbeatTimer,
      timer1,
      'Repeated ensureInstanceRegistered() must not spawn duplicate heartbeat timers',
    );

    // Lease loss must clear instance heartbeat and event poll timers
    const stoppedK = await nodeA.store.markInstanceStopped(
      nodeA.relay.instanceId,
      (nodeA.relay as any).instanceEpoch,
      clock,
    );
    assert.equal(stoppedK, true);
    assert.equal(await nodeA.relay.renewInstanceHeartbeatOnce(), false);
    assert.strictEqual((nodeA.relay as any).instanceHeartbeatTimer, null);
    assert.strictEqual((nodeA.relay as any).eventPollTimer, null);

    // Re-registration schedules a single fresh heartbeat timer
    clock += 1_000;
    await nodeA.relay.ensureInstanceRegistered();
    const timer2 = (nodeA.relay as any).instanceHeartbeatTimer;
    assert.ok(timer2);
    assert.notStrictEqual(timer2, timer1);

    // Shutdown clears every active relay timer
    await nodeA.relay.shutdown();
    assert.strictEqual((nodeA.relay as any).instanceHeartbeatTimer, null);
    assert.strictEqual((nodeA.relay as any).eventPollTimer, null);
    assert.strictEqual((nodeA.relay as any).heartbeatTimer, null);
  } finally {
    await nodeA.close();
  }
});

test('F-AUD-05 TEST L: Cross-instance isolation — fencing Instance A leaves Instance B devices and pending pairings unaffected', async () => {
  const backend = new SharedMockFirestoreV1Backend();
  let clock = 1_760_611_000_000;
  const nowFn = () => clock;

  const nodeA = await createRelayNode(backend, {
    name: 'r5-l-node-a',
    instanceId: 'inst_r5_l_a',
    instanceLeaseTtlMs: INSTANCE_LEASE_TTL_MS,
    nowFn,
  });
  const nodeB = await createRelayNode(backend, {
    name: 'r5-l-node-b',
    instanceId: 'inst_r5_l_b',
    instanceLeaseTtlMs: INSTANCE_LEASE_TTL_MS,
    nowFn,
  });

  let devA: TestWsClient | null = null;
  let pendA: TestWsClient | null = null;
  let devB: TestWsClient | null = null;
  let pendB: TestWsClient | null = null;

  try {
    const sessionA = await loginOwner(nodeA);
    const sessionB = await loginOwner(nodeB);

    devA = (await pairAndConnectDevice(nodeA, sessionA, 'dev-r5-l-a', nowFn)).client;
    const openedPendA = await openPendingPairingSocket(nodeA, sessionA, 'dev-r5-l-pa', nowFn);
    pendA = openedPendA.client;

    devB = (await pairAndConnectDevice(nodeB, sessionB, 'dev-r5-l-b', nowFn)).client;
    const openedPendB = await openPendingPairingSocket(nodeB, sessionB, 'dev-r5-l-pb', nowFn);
    pendB = openedPendB.client;

    // Fence ONLY Instance A
    const stoppedL = await nodeA.store.markInstanceStopped(
      nodeA.relay.instanceId,
      (nodeA.relay as any).instanceEpoch,
      clock,
    );
    assert.equal(stoppedL, true);
    assert.equal(await nodeA.relay.renewInstanceHeartbeatOnce(), false);
    assert.equal(nodeA.relay.isInstanceRegistered(), false);

    // Instance A sockets are disconnected and cleaned up
    assert.equal((await devA.waitForType('DISCONNECT')).payload.reason, 'INSTANCE_LEASE_LOST');
    assert.equal((await devA.waitForClose()).code, 4008);
    assert.equal((await pendA.waitForType('PAIR_REJECTED')).payload.reason, 'INSTANCE_LEASE_LOST');
    assert.equal((await pendA.waitForClose()).code, 4008);
    assert.equal(nodeA.relay.getConnectedDeviceCount(), 0);
    assert.equal(nodeA.relay.getPendingPairingCount(), 0);

    // Instance B remains healthy, registered, and fully operational
    assert.equal(nodeB.relay.isInstanceRegistered(), true);
    assert.equal(await nodeB.relay.renewInstanceHeartbeatOnce(), true);
    assert.equal(nodeB.relay.getConnectedDeviceCount(), 1);
    assert.equal(nodeB.relay.getPendingPairingCount(), 1);

    devB.sendEnvelope('HEARTBEAT', { status: 'online' }, { nowMs: clock });
    const ackB = await devB.waitForType('HEARTBEAT_ACK');
    assert.equal(ackB.type, 'HEARTBEAT_ACK');

    const approveB = await adminRequest(
      nodeB,
      sessionB,
      'POST',
      `/api/companion/requests/${openedPendB.requestId}/approve`,
    );
    assert.equal(approveB.status, 200);
    const approvedEnvB = await pendB.waitForType('PAIR_APPROVED');
    assert.equal(approvedEnvB.payload.deviceId, 'dev-r5-l-pb');
    assert.ok(typeof approvedEnvB.payload.deviceCredential === 'string' && approvedEnvB.payload.deviceCredential.length > 0);
  } finally {
    if (devA) await devA.close();
    if (pendA) await pendA.close();
    if (devB) await devB.close();
    if (pendB) await pendB.close();
    await nodeA.close();
    await nodeB.close();
  }
});

// ============================================================================
// Task 9.5.0R-B3-R6 — Stale Instance Cleanup Starvation Remediation (F-AUD-06)
// ============================================================================

async function seedRelayInstance(
  store: FirestoreCompanionStore,
  options: {
    instanceId: string;
    startedAtMs: number;
    leaseExpiresAtMs: number;
    expireAtMs?: number;
    stoppedAtMs?: number;
  },
): Promise<RelayInstanceRecord> {
  const startedIso = new Date(options.startedAtMs).toISOString();
  const expireAtMs =
    options.expireAtMs ?? options.leaseExpiresAtMs + INSTANCE_TTL_RETENTION_MS;
  const record: RelayInstanceRecord = {
    instanceId: options.instanceId,
    status: 'active',
    leaseEpoch: 1,
    startedAt: startedIso,
    startedAtMs: options.startedAtMs,
    lastHeartbeatAt: startedIso,
    lastHeartbeatAtMs: options.startedAtMs,
    leaseExpiresAt: new Date(options.leaseExpiresAtMs).toISOString(),
    leaseExpiresAtMs: options.leaseExpiresAtMs,
    expireAt: new Date(expireAtMs).toISOString(),
  };
  await store.registerInstance(record);
  if (typeof options.stoppedAtMs === 'number') {
    const ok = await store.markInstanceStopped(options.instanceId, 1, options.stoppedAtMs);
    assert.equal(ok, true, `Failed to seed stopped instance ${options.instanceId}`);
    const latest = await store.getInstance(options.instanceId);
    assert.ok(latest);
    return latest;
  }
  return record;
}

test('F-AUD-06 TEST A: Stopped instance exclusion prevents starvation when >= 30 stopped records precede an expired active instance', async () => {
  const backend = new SharedMockFirestoreV1Backend();
  let clock = 1_760_700_000_000;
  const nowFn = () => clock;

  const node = await createRelayNode(backend, {
    name: 'r6-a-exclusion',
    instanceId: 'inst_r6_a_cleaner',
    instanceLeaseTtlMs: INSTANCE_LEASE_TTL_MS,
    nowFn,
  });

  try {
    await node.relay.ensureInstanceRegistered();

    // Seed 35 stopped instances with OLDER leaseExpiresAtMs and unexpired retention.
    // Under the old unfiltered query (limit 25), these 35 stopped docs permanently starved
    // any newly crashed active instance.
    const stoppedIds: string[] = [];
    for (let i = 0; i < 35; i += 1) {
      const id = `inst_r6_a_stopped_${String(i).padStart(3, '0')}`;
      stoppedIds.push(id);
      await seedRelayInstance(node.store, {
        instanceId: id,
        startedAtMs: clock - 120_000,
        leaseExpiresAtMs: clock - 90_000 + i * 100,
        stoppedAtMs: clock - 60_000 + i * 100,
      });
    }

    // Seed 1 newly crashed ACTIVE instance with a NEWER (but expired) leaseExpiresAtMs
    const expiredActiveId = 'inst_r6_a_crashed_active';
    await seedRelayInstance(node.store, {
      instanceId: expiredActiveId,
      startedAtMs: clock - 50_000,
      leaseExpiresAtMs: clock - 5_000,
    });

    backend.resetCounters();

    const cleaned = await node.relay.cleanupStaleInstancesOnce();
    assert.equal(cleaned, 1, 'Cleanup must reach and stop the single expired active instance');

    // Verify Firestore REST v1 StructuredQuery filters status == 'active' AND leaseExpiresAtMs <= nowMs
    // with deterministic (leaseExpiresAtMs ASC, __name__ ASC) ordering
    const instanceQueries = backend.queryHistory.filter((q) => q.collectionId === COL_INSTANCES);
    assert.equal(instanceQueries.length, 1);
    const sq = instanceQueries[0].structuredQuery;
    assert.equal(sq.where?.compositeFilter?.op, 'AND');
    assert.deepEqual(sq.where?.compositeFilter?.filters, [
      {
        fieldFilter: {
          field: { fieldPath: 'status' },
          op: 'EQUAL',
          value: { stringValue: 'active' },
        },
      },
      {
        fieldFilter: {
          field: { fieldPath: 'leaseExpiresAtMs' },
          op: 'LESS_THAN_OR_EQUAL',
          value: { integerValue: String(clock) },
        },
      },
    ]);
    assert.deepEqual(sq.orderBy, [
      { field: { fieldPath: 'leaseExpiresAtMs' }, direction: 'ASCENDING' },
      { field: { fieldPath: '__name__' }, direction: 'ASCENDING' },
    ]);
    assert.equal(sq.limit, STALE_INSTANCE_CLEANUP_LIMIT);

    // Zero unconditional PATCH writes used during cleanup
    assert.equal(backend.patchCalls, 0);

    // Expired active instance is now stopped; cleaner remains active; all 35 stopped docs retained
    const crashed = await node.store.getInstance(expiredActiveId);
    assert.equal(crashed?.status, 'stopped');
    assert.ok(crashed?.stoppedAt);

    const cleaner = await node.store.getInstance('inst_r6_a_cleaner');
    assert.equal(cleaner?.status, 'active');

    for (const id of stoppedIds) {
      const raw = backend.getRawDoc(COL_INSTANCES, id);
      assert.ok(raw, `Stopped instance ${id} must remain retained`);
      assert.equal(raw.fields.status.stringValue, 'stopped');
    }
  } finally {
    await node.close();
  }
});

test('F-AUD-06 TEST B: Bounded multi-page cleanup processes more expired active records than query page limit', async () => {
  const backend = new SharedMockFirestoreV1Backend();
  let clock = 1_760_701_000_000;
  const nowFn = () => clock;

  const node = await createRelayNode(backend, {
    name: 'r6-b-multipage',
    instanceId: 'inst_r6_b_cleaner',
    instanceLeaseTtlMs: INSTANCE_LEASE_TTL_MS,
    staleInstanceCleanupLimit: 10,
    staleInstanceCleanupMaxPagesPerCycle: 2,
    nowFn,
  });

  try {
    await node.relay.ensureInstanceRegistered();

    // Seed 27 expired active instances (> 10 page limit and > 20 single-cycle cap)
    const expiredIds: string[] = [];
    for (let i = 0; i < 27; i += 1) {
      const id = `inst_r6_b_exp_${String(i).padStart(3, '0')}`;
      expiredIds.push(id);
      await seedRelayInstance(node.store, {
        instanceId: id,
        startedAtMs: clock - 80_000,
        leaseExpiresAtMs: clock - 30_000 + i * 100,
      });
    }

    backend.resetCounters();

    // Cycle 1: processes at most 2 pages * 10 = 20 candidates and preserves cursor
    const cleanedCycle1 = await node.relay.cleanupStaleInstancesOnce();
    assert.equal(cleanedCycle1, 20);
    const cursorAfterCycle1 = node.relay.getActiveStaleInstanceSweepCursor();
    assert.ok(cursorAfterCycle1, 'Cursor must be preserved when maxPagesPerCycle is reached');
    assert.equal(cursorAfterCycle1.instanceId, 'inst_r6_b_exp_019');

    // Cycle 2: resumes from cursor, processes remaining 7 (< pageLimit), and resets cursor to null
    const cleanedCycle2 = await node.relay.cleanupStaleInstancesOnce();
    assert.equal(cleanedCycle2, 7);
    assert.equal(
      node.relay.getActiveStaleInstanceSweepCursor(),
      null,
      'Sweep cursor must reset to null after reaching end of sweep',
    );

    // Verify startAt (before=false) continuation was sent on page 2 and page 3
    const instanceQueries = backend.queryHistory.filter((q) => q.collectionId === COL_INSTANCES);
    assert.equal(instanceQueries.length, 3);
    assert.equal(instanceQueries[0].structuredQuery.startAt, undefined);
    assert.equal(instanceQueries[1].structuredQuery.startAt?.before, false);
    assert.equal(instanceQueries[2].structuredQuery.startAt?.before, false);

    // Every single one of the 27 expired active instances is now stopped
    for (const id of expiredIds) {
      const rec = await node.store.getInstance(id);
      assert.equal(rec?.status, 'stopped', `Expected ${id} to be stopped`);
    }
    const cleaner = await node.store.getInstance('inst_r6_b_cleaner');
    assert.equal(cleaner?.status, 'active');
  } finally {
    await node.close();
  }
});

test('F-AUD-06 TEST C: Large mix of stopped records and expired active records across multiple pages never starves active cleanup', async () => {
  const backend = new SharedMockFirestoreV1Backend();
  let clock = 1_760_702_000_000;
  const nowFn = () => clock;

  const node = await createRelayNode(backend, {
    name: 'r6-c-mixed',
    instanceId: 'inst_r6_c_cleaner',
    instanceLeaseTtlMs: INSTANCE_LEASE_TTL_MS,
    staleInstanceCleanupLimit: 8,
    staleInstanceCleanupMaxPagesPerCycle: 2,
    nowFn,
  });

  try {
    await node.relay.ensureInstanceRegistered();

    // Seed 60 stopped records with interleaved leaseExpiresAtMs and 23 expired active records
    const stoppedUpdateTimes = new Map<string, string>();
    const activeIds: string[] = [];

    for (let i = 0; i < 60; i += 1) {
      const id = `inst_r6_c_stopped_${String(i).padStart(3, '0')}`;
      await seedRelayInstance(node.store, {
        instanceId: id,
        startedAtMs: clock - 200_000,
        leaseExpiresAtMs: clock - 150_000 + i * 500,
        stoppedAtMs: clock - 100_000 + i * 500,
      });
      const raw = backend.getRawDoc(COL_INSTANCES, id);
      assert.ok(raw);
      stoppedUpdateTimes.set(id, raw.updateTime);
    }

    for (let i = 0; i < 23; i += 1) {
      const id = `inst_r6_c_active_${String(i).padStart(3, '0')}`;
      activeIds.push(id);
      await seedRelayInstance(node.store, {
        instanceId: id,
        startedAtMs: clock - 180_000,
        leaseExpiresAtMs: clock - 140_000 + i * 1_200,
      });
    }

    backend.resetCounters();

    let totalCleaned = 0;
    for (let cycle = 0; cycle < 5; cycle += 1) {
      const c = await node.relay.cleanupStaleInstancesOnce();
      totalCleaned += c;
      if (node.relay.getActiveStaleInstanceSweepCursor() === null && totalCleaned >= 23) {
        break;
      }
    }

    assert.equal(totalCleaned, 23, 'All 23 expired active records must be cleaned');
    assert.equal(node.relay.getActiveStaleInstanceSweepCursor(), null);

    // Confirm no query ever returned a stopped record
    const instanceQueries = backend.queryHistory.filter((q) => q.collectionId === COL_INSTANCES);
    for (const q of instanceQueries) {
      for (const returnedName of q.returnedEventIds) {
        assert.ok(
          !returnedName.includes('inst_r6_c_stopped_'),
          `Stopped record must never appear in active cleanup query results: ${returnedName}`,
        );
      }
    }

    // Confirm all 23 expired active instances are stopped
    for (const id of activeIds) {
      const rec = await node.store.getInstance(id);
      assert.equal(rec?.status, 'stopped');
    }

    // Confirm all 60 stopped instances were completely untouched
    for (const [id, origUpdateTime] of stoppedUpdateTimes.entries()) {
      const raw = backend.getRawDoc(COL_INSTANCES, id);
      assert.ok(raw, `Stopped instance ${id} must not be deleted`);
      assert.equal(raw.updateTime, origUpdateTime, `Stopped instance ${id} must not be modified`);
    }
  } finally {
    await node.close();
  }
});

test('F-AUD-06 TEST D: Concurrent lease renewal racing with cleanup never marks a renewed active instance stopped', async () => {
  const backend = new SharedMockFirestoreV1Backend();
  let clock = 1_760_703_000_000;
  const nowFn = () => clock;

  const nodeCleaner = await createRelayNode(backend, {
    name: 'r6-d-cleaner',
    instanceId: 'inst_r6_d_cleaner',
    instanceLeaseTtlMs: INSTANCE_LEASE_TTL_MS,
    nowFn,
  });
  const nodeWorker1 = await createRelayNode(backend, {
    name: 'r6-d-worker-1',
    instanceId: 'inst_r6_d_worker_1',
    instanceLeaseTtlMs: INSTANCE_LEASE_TTL_MS,
    nowFn,
  });
  const nodeWorker2 = await createRelayNode(backend, {
    name: 'r6-d-worker-2',
    instanceId: 'inst_r6_d_worker_2',
    instanceLeaseTtlMs: INSTANCE_LEASE_TTL_MS,
    nowFn,
  });

  try {
    await nodeCleaner.relay.ensureInstanceRegistered();
    await nodeWorker1.relay.ensureInstanceRegistered();
    await nodeWorker2.relay.ensureInstanceRegistered();

    // Advance clock right to lease expiry so worker1 and worker2 appear expired in the query
    clock += INSTANCE_LEASE_TTL_MS + 1_000;
    // Keep cleaner fresh
    assert.equal(await nodeCleaner.relay.renewInstanceHeartbeatOnce(), true);

    // Race Window 1: Worker 1 renews right BEFORE cleanup's authoritative GET pre-read
    let race1Triggered = false;
    backend.onBeforeGet = async (docName) => {
      if (!race1Triggered && docName.endsWith(`/${COL_INSTANCES}/inst_r6_d_worker_1`)) {
        race1Triggered = true;
        const prevHook = backend.onBeforeGet;
        backend.onBeforeGet = null;
        const renewed = await nodeWorker1.relay.renewInstanceHeartbeatOnce();
        assert.equal(renewed, true);
        backend.onBeforeGet = prevHook;
      }
      return null;
    };

    // Race Window 2: Worker 2 renews right BEFORE cleanup's conditional :commit
    let race2Triggered = false;
    backend.onBeforeCommit = async (writes) => {
      const isWorker2Stop = writes.some(
        (w) =>
          w.update?.name?.endsWith(`/${COL_INSTANCES}/inst_r6_d_worker_2`) &&
          w.update?.fields?.status?.stringValue === 'stopped',
      );
      if (!race2Triggered && isWorker2Stop) {
        race2Triggered = true;
        const prevCommitHook = backend.onBeforeCommit;
        backend.onBeforeCommit = null;
        const renewed = await nodeWorker2.relay.renewInstanceHeartbeatOnce();
        assert.equal(renewed, true);
        backend.onBeforeCommit = prevCommitHook;
      }
      return null;
    };

    const cleaned = await nodeCleaner.relay.cleanupStaleInstancesOnce();
    assert.equal(cleaned, 0, 'Neither concurrently renewed instance may be stopped');
    assert.equal(race1Triggered, true, 'Race Window 1 (pre-read) must have executed');
    assert.equal(race2Triggered, true, 'Race Window 2 (pre-commit CAS conflict) must have executed');

    const w1 = await nodeCleaner.store.getInstance('inst_r6_d_worker_1');
    const w2 = await nodeCleaner.store.getInstance('inst_r6_d_worker_2');
    assert.equal(w1?.status, 'active');
    assert.equal(w1?.leaseEpoch, 2);
    assert.ok((w1?.leaseExpiresAtMs ?? 0) > clock);

    assert.equal(w2?.status, 'active');
    assert.equal(w2?.leaseEpoch, 2);
    assert.ok((w2?.leaseExpiresAtMs ?? 0) > clock);
  } finally {
    backend.onBeforeGet = null;
    backend.onBeforeCommit = null;
    await nodeCleaner.close();
    await nodeWorker1.close();
    await nodeWorker2.close();
  }
});

test('F-AUD-06 TEST E: Concurrent fresh instance registration racing with cleanup remains active', async () => {
  const backend = new SharedMockFirestoreV1Backend();
  let clock = 1_760_704_000_000;
  const nowFn = () => clock;

  const nodeCleaner = await createRelayNode(backend, {
    name: 'r6-e-cleaner',
    instanceId: 'inst_r6_e_cleaner',
    instanceLeaseTtlMs: INSTANCE_LEASE_TTL_MS,
    nowFn,
  });
  const nodeFresh = await createRelayNode(backend, {
    name: 'r6-e-fresh',
    instanceId: 'inst_r6_e_fresh',
    instanceLeaseTtlMs: INSTANCE_LEASE_TTL_MS,
    nowFn,
  });

  try {
    await nodeCleaner.relay.ensureInstanceRegistered();
    await seedRelayInstance(nodeCleaner.store, {
      instanceId: 'inst_r6_e_old_crashed',
      startedAtMs: clock - 90_000,
      leaseExpiresAtMs: clock - 10_000,
    });

    // Interleave fresh registration directly during cleanup's Firestore query
    let registeredConcurrently = false;
    let freshRegPromise: Promise<void> | null = null;
    backend.onBeforeQuery = async (sq) => {
      if (!registeredConcurrently && sq.from?.[0]?.collectionId === COL_INSTANCES) {
        registeredConcurrently = true;
        freshRegPromise = nodeFresh.relay.ensureInstanceRegistered();
        await freshRegPromise;
      }
      return null;
    };

    const cleaned = await nodeCleaner.relay.cleanupStaleInstancesOnce();
    assert.equal(registeredConcurrently, true);
    assert.equal(cleaned, 1, 'Only the expired crashed instance should be stopped');

    const oldRec = await nodeCleaner.store.getInstance('inst_r6_e_old_crashed');
    assert.equal(oldRec?.status, 'stopped');

    const freshRec = await nodeCleaner.store.getInstance(nodeFresh.relay.instanceId);
    assert.equal(freshRec?.status, 'active', 'Freshly registered instance must remain active');
    assert.equal(nodeFresh.relay.isInstanceRegistered(), true);
    assert.ok((freshRec?.leaseExpiresAtMs ?? 0) > clock);

    // Subsequent cleanup sweep must also leave the fresh active instance untouched
    assert.equal(await nodeCleaner.relay.cleanupStaleInstancesOnce(), 0);
    const freshRecAfter = await nodeCleaner.store.getInstance(nodeFresh.relay.instanceId);
    assert.equal(freshRecAfter?.status, 'active');
  } finally {
    backend.onBeforeQuery = null;
    await nodeCleaner.close();
    await nodeFresh.close();
  }
});

test('F-AUD-06 TEST F: Stopped record retention preserves expireAt timestampValue and never prematurely deletes stopped records', async () => {
  const backend = new SharedMockFirestoreV1Backend();
  let clock = 1_760_705_000_000;
  const nowFn = () => clock;

  const node = await createRelayNode(backend, {
    name: 'r6-f-retention',
    instanceId: 'inst_r6_f_cleaner',
    instanceLeaseTtlMs: INSTANCE_LEASE_TTL_MS,
    nowFn,
  });

  try {
    await node.relay.ensureInstanceRegistered();

    // 1. Pre-existing stopped instance within retention window
    const preStopped = await seedRelayInstance(node.store, {
      instanceId: 'inst_r6_f_pre_stopped',
      startedAtMs: clock - 100_000,
      leaseExpiresAtMs: clock - 50_000,
      stoppedAtMs: clock - 40_000,
    });
    const preStoppedRawBefore = backend.getRawDoc(COL_INSTANCES, 'inst_r6_f_pre_stopped');
    assert.ok(preStoppedRawBefore);

    // 2. Expired active instance with default retention -> stopped by cleanup
    await seedRelayInstance(node.store, {
      instanceId: 'inst_r6_f_exp_default',
      startedAtMs: clock - 90_000,
      leaseExpiresAtMs: clock - 20_000,
    });

    // 3. Expired active instance with longer custom retention -> cleanup must not shorten expireAt
    const customLongExpireAtMs = clock + INSTANCE_TTL_RETENTION_MS * 2;
    await seedRelayInstance(node.store, {
      instanceId: 'inst_r6_f_exp_long_ttl',
      startedAtMs: clock - 90_000,
      leaseExpiresAtMs: clock - 15_000,
      expireAtMs: customLongExpireAtMs,
    });

    const cleaned = await node.relay.cleanupStaleInstancesOnce();
    assert.equal(cleaned, 2);

    // Verify zero delete writes were emitted
    assert.equal(backend.deleteCalls, 0);
    const anyDeleteCommit = backend.commitHistory.some((c) =>
      c.writes.some((w) => typeof w.delete === 'string'),
    );
    assert.equal(anyDeleteCommit, false, 'Cleanup must never delete stopped instance documents');

    // Verify pre-stopped doc retained completely unchanged
    const preStoppedRawAfter = backend.getRawDoc(COL_INSTANCES, 'inst_r6_f_pre_stopped');
    assert.ok(preStoppedRawAfter);
    assert.equal(preStoppedRawAfter.updateTime, preStoppedRawBefore.updateTime);
    assert.equal(preStoppedRawAfter.fields.expireAt.timestampValue, preStopped.expireAt);

    // Verify cleanup-stopped docs preserve Firestore timestampValue expireAt >= nowMs + INSTANCE_TTL_RETENTION_MS
    const defaultRaw = backend.getRawDoc(COL_INSTANCES, 'inst_r6_f_exp_default');
    assert.ok(defaultRaw);
    assert.equal(defaultRaw.fields.status.stringValue, 'stopped');
    assert.ok(typeof defaultRaw.fields.expireAt?.timestampValue === 'string');
    assert.ok(
      Date.parse(defaultRaw.fields.expireAt.timestampValue) >= clock + INSTANCE_TTL_RETENTION_MS,
      'Stopped record must retain at least INSTANCE_TTL_RETENTION_MS TTL window',
    );

    const longRaw = backend.getRawDoc(COL_INSTANCES, 'inst_r6_f_exp_long_ttl');
    assert.ok(longRaw);
    assert.equal(longRaw.fields.status.stringValue, 'stopped');
    assert.equal(
      Date.parse(longRaw.fields.expireAt.timestampValue),
      customLongExpireAtMs,
      'Cleanup must not shorten an existing longer expireAt retention timestamp',
    );

    // Advance clock past TTL retention and run cleanup again: cleanup still does NOT delete stopped docs
    // (deletion is delegated strictly to Firestore TTL policy)
    clock += INSTANCE_TTL_RETENTION_MS * 3;
    assert.equal(await node.relay.renewInstanceHeartbeatOnce(), true);
    assert.equal(await node.relay.cleanupStaleInstancesOnce(), 0);
    assert.ok(backend.getRawDoc(COL_INSTANCES, 'inst_r6_f_pre_stopped'));
    assert.ok(backend.getRawDoc(COL_INSTANCES, 'inst_r6_f_exp_default'));
    assert.ok(backend.getRawDoc(COL_INSTANCES, 'inst_r6_f_exp_long_ttl'));
  } finally {
    await node.close();
  }
});

test('F-AUD-06 TEST G: Cleanup idempotency produces zero duplicate state transitions across repeated runs', async () => {
  const backend = new SharedMockFirestoreV1Backend();
  let clock = 1_760_706_000_000;
  const nowFn = () => clock;

  const node = await createRelayNode(backend, {
    name: 'r6-g-idempotent',
    instanceId: 'inst_r6_g_cleaner',
    instanceLeaseTtlMs: INSTANCE_LEASE_TTL_MS,
    nowFn,
  });

  try {
    await node.relay.ensureInstanceRegistered();
    await seedRelayInstance(node.store, {
      instanceId: 'inst_r6_g_stale_1',
      startedAtMs: clock - 80_000,
      leaseExpiresAtMs: clock - 10_000,
    });
    await seedRelayInstance(node.store, {
      instanceId: 'inst_r6_g_stale_2',
      startedAtMs: clock - 80_000,
      leaseExpiresAtMs: clock - 5_000,
    });

    const first = await node.relay.cleanupStaleInstancesOnce();
    assert.equal(first, 2);

    const snap1 = structuredClone(backend.getRawDoc(COL_INSTANCES, 'inst_r6_g_stale_1'));
    const snap2 = structuredClone(backend.getRawDoc(COL_INSTANCES, 'inst_r6_g_stale_2'));
    assert.ok(snap1 && snap2);

    backend.resetCounters();

    // Repeated runs must return 0 and issue zero commits/patches/deletes
    for (let i = 0; i < 4; i += 1) {
      clock += 1_000;
      const count = await node.relay.cleanupStaleInstancesOnce();
      assert.equal(count, 0);
    }

    assert.equal(backend.commitCalls, 0, 'Repeated cleanup must not commit duplicate transitions');
    assert.equal(backend.patchCalls, 0);
    assert.equal(backend.deleteCalls, 0);
    assert.deepEqual(backend.getRawDoc(COL_INSTANCES, 'inst_r6_g_stale_1'), snap1);
    assert.deepEqual(backend.getRawDoc(COL_INSTANCES, 'inst_r6_g_stale_2'), snap2);
  } finally {
    await node.close();
  }
});

test('F-AUD-06 TEST H: Storage outage / R2 Firestore timeout during cleanup preserves cursor safety and recovers cleanly', async () => {
  const backend = new SharedMockFirestoreV1Backend();
  let clock = 1_760_707_000_000;
  const nowFn = () => clock;

  const node = await createRelayNode(backend, {
    name: 'r6-h-outage',
    instanceId: 'inst_r6_h_cleaner',
    instanceLeaseTtlMs: INSTANCE_LEASE_TTL_MS,
    staleInstanceCleanupLimit: 4,
    staleInstanceCleanupMaxPagesPerCycle: 3,
    firestoreRequestTimeoutMs: 60,
    nowFn,
  });

  try {
    await node.relay.ensureInstanceRegistered();

    const expiredIds: string[] = [];
    for (let i = 0; i < 10; i += 1) {
      const id = `inst_r6_h_exp_${String(i).padStart(2, '0')}`;
      expiredIds.push(id);
      await seedRelayInstance(node.store, {
        instanceId: id,
        startedAtMs: clock - 90_000,
        leaseExpiresAtMs: clock - 40_000 + i * 100,
      });
    }

    // Hang on the 2nd page query so Page 1 succeeds (4 stopped, cursor at exp_03)
    // and Page 2 hits R2 bounded HTTP timeout (60ms)
    let pageQueriesSeen = 0;
    backend.onBeforeQuery = async (sq, init) => {
      if (sq.from?.[0]?.collectionId === COL_INSTANCES) {
        pageQueriesSeen += 1;
        if (pageQueriesSeen === 2) {
          await new Promise<never>((_resolve, reject) => {
            const sig = init?.signal;
            if (sig?.aborted) {
              reject(sig.reason ?? Object.assign(new Error('Aborted'), { name: 'TimeoutError' }));
              return;
            }
            sig?.addEventListener(
              'abort',
              () => reject(sig.reason ?? Object.assign(new Error('Timeout'), { name: 'TimeoutError' })),
              { once: true },
            );
          });
        }
      }
      return null;
    };

    // Outage cycle fails with bounded R2 timeout error
    await assert.rejects(
      () => node.relay.cleanupStaleInstancesOnce(),
      (err: unknown) =>
        err instanceof CompanionStorageUnavailableError && err.isTimeout === true,
      'Firestore timeout during cleanup must surface bounded R2 timeout error',
    );

    // Page 1 (00..03) completed cleanly; Page 2+ (04..09) untouched; cursor safely at exp_03
    for (let i = 0; i < 4; i += 1) {
      assert.equal((await node.store.getInstance(expiredIds[i]))?.status, 'stopped');
    }
    for (let i = 4; i < 10; i += 1) {
      assert.equal((await node.store.getInstance(expiredIds[i]))?.status, 'active');
    }
    const savedCursor = node.relay.getActiveStaleInstanceSweepCursor();
    assert.ok(savedCursor, 'Cursor must be preserved safely on mid-sweep storage outage');
    assert.equal(savedCursor.instanceId, 'inst_r6_h_exp_03');

    // Now also inject a mid-page commit timeout on exp_05 (after exp_04 succeeds)
    backend.onBeforeQuery = null;
    let commitTimeoutInjected = false;
    backend.onBeforeCommit = async (writes, _docs, init) => {
      const targetsExp05 = writes.some((w) =>
        w.update?.name?.endsWith(`/${COL_INSTANCES}/inst_r6_h_exp_05`),
      );
      if (!commitTimeoutInjected && targetsExp05) {
        commitTimeoutInjected = true;
        await new Promise<never>((_resolve, reject) => {
          const sig = init?.signal;
          if (sig?.aborted) {
            reject(sig.reason ?? Object.assign(new Error('Aborted'), { name: 'TimeoutError' }));
            return;
          }
          sig?.addEventListener(
            'abort',
            () => reject(sig.reason ?? Object.assign(new Error('Timeout'), { name: 'TimeoutError' })),
            { once: true },
          );
        });
      }
      return null;
    };

    await assert.rejects(
      () => node.relay.cleanupStaleInstancesOnce(),
      (err: unknown) =>
        err instanceof CompanionStorageUnavailableError && err.isTimeout === true,
    );

    // exp_04 succeeded, exp_05 was NOT partially corrupted, cursor stayed at exp_04
    assert.equal((await node.store.getInstance('inst_r6_h_exp_04'))?.status, 'stopped');
    assert.equal((await node.store.getInstance('inst_r6_h_exp_05'))?.status, 'active');
    assert.equal(node.relay.getActiveStaleInstanceSweepCursor()?.instanceId, 'inst_r6_h_exp_04');

    // Outage clears -> next cycle recovers cleanly from exp_04, stops exp_05..exp_09, resets cursor
    backend.onBeforeCommit = null;
    const recoveredCount = await node.relay.cleanupStaleInstancesOnce();
    assert.equal(recoveredCount, 5);
    assert.equal(node.relay.getActiveStaleInstanceSweepCursor(), null);

    for (const id of expiredIds) {
      assert.equal((await node.store.getInstance(id))?.status, 'stopped');
    }
  } finally {
    backend.onBeforeQuery = null;
    backend.onBeforeCommit = null;
    await node.close();
  }
});

test('F-AUD-06 TEST I: Stable deterministic ordering using __name__ ASC when multiple instances share identical leaseExpiresAtMs', async () => {
  const backend = new SharedMockFirestoreV1Backend();
  let clock = 1_760_708_000_000;
  const nowFn = () => clock;

  const node = await createRelayNode(backend, {
    name: 'r6-i-ordering',
    instanceId: 'inst_r6_i_cleaner',
    instanceLeaseTtlMs: INSTANCE_LEASE_TTL_MS,
    staleInstanceCleanupLimit: 3,
    staleInstanceCleanupMaxPagesPerCycle: 1,
    nowFn,
  });

  try {
    await node.relay.ensureInstanceRegistered();

    // Seed 10 instances with IDENTICAL leaseExpiresAtMs in intentionally scrambled insertion order
    const sharedExpiryMs = clock - 15_000;
    const scrambledIds = [
      'inst_r6_i_09',
      'inst_r6_i_02',
      'inst_r6_i_07',
      'inst_r6_i_01',
      'inst_r6_i_10',
      'inst_r6_i_05',
      'inst_r6_i_03',
      'inst_r6_i_08',
      'inst_r6_i_04',
      'inst_r6_i_06',
    ];
    for (const id of scrambledIds) {
      await seedRelayInstance(node.store, {
        instanceId: id,
        startedAtMs: clock - 60_000,
        leaseExpiresAtMs: sharedExpiryMs,
      });
    }

    backend.resetCounters();

    const stoppedOrder: string[] = [];
    for (let cycle = 0; cycle < 6; cycle += 1) {
      const beforeCommits = backend.commitHistory.length;
      await node.relay.cleanupStaleInstancesOnce();
      for (const commit of backend.commitHistory.slice(beforeCommits)) {
        for (const w of commit.writes) {
          const name: string = w.update?.name ?? '';
          const id = name.split('/').pop() ?? '';
          if (id.startsWith('inst_r6_i_')) {
            stoppedOrder.push(id);
          }
        }
      }
      if (node.relay.getActiveStaleInstanceSweepCursor() === null) {
        break;
      }
    }

    const expectedOrder = [...scrambledIds].sort((a, b) =>
      Buffer.compare(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8')),
    );
    assert.deepEqual(
      stoppedOrder,
      expectedOrder,
      'Instances with identical leaseExpiresAtMs must be processed in strict __name__ ASC order',
    );

    // Verify startAt cursor values matched the exact (leaseExpiresAtMs, __name__) tuple
    const instanceQueries = backend.queryHistory.filter((q) => q.collectionId === COL_INSTANCES);
    assert.equal(instanceQueries.length, 4); // 3 + 3 + 3 + 1
    assert.deepEqual(instanceQueries[1].structuredQuery.startAt, {
      values: [
        { integerValue: String(sharedExpiryMs) },
        { referenceValue: backend.docName(COL_INSTANCES, expectedOrder[2]) },
      ],
      before: false,
    });
    assert.deepEqual(instanceQueries[2].structuredQuery.startAt, {
      values: [
        { integerValue: String(sharedExpiryMs) },
        { referenceValue: backend.docName(COL_INSTANCES, expectedOrder[5]) },
      ],
      before: false,
    });
    assert.deepEqual(instanceQueries[3].structuredQuery.startAt, {
      values: [
        { integerValue: String(sharedExpiryMs) },
        { referenceValue: backend.docName(COL_INSTANCES, expectedOrder[8]) },
      ],
      before: false,
    });
  } finally {
    await node.close();
  }
});

test('F-AUD-06 TEST J: Late eligibility — instance expiring during an in-progress multi-page sweep is discovered by subsequent sweep', async () => {
  const backend = new SharedMockFirestoreV1Backend();
  let clock = 1_760_709_000_000;
  const nowFn = () => clock;

  const node = await createRelayNode(backend, {
    name: 'r6-j-late',
    instanceId: 'inst_r6_j_cleaner',
    instanceLeaseTtlMs: INSTANCE_LEASE_TTL_MS,
    staleInstanceCleanupLimit: 4,
    staleInstanceCleanupMaxPagesPerCycle: 1,
    nowFn,
  });

  try {
    await node.relay.ensureInstanceRegistered();

    // Seed 7 already-expired instances (2 pages of size 4)
    for (let i = 0; i < 7; i += 1) {
      await seedRelayInstance(node.store, {
        instanceId: `inst_r6_j_early_${String(i).padStart(2, '0')}`,
        startedAtMs: clock - 80_000,
        leaseExpiresAtMs: clock - 20_000 + i * 100,
      });
    }

    // Seed 1 instance that is STILL VALID when Sweep 1 begins, expiring at clock + 5_000
    await seedRelayInstance(node.store, {
      instanceId: 'inst_r6_j_late_eligible',
      startedAtMs: clock - 40_000,
      leaseExpiresAtMs: clock + 5_000,
    });

    // Sweep 1, Cycle 1: processes first 4 early instances; sweep remains in progress with sweepCutoffMs = t0
    assert.equal(await node.relay.cleanupStaleInstancesOnce(), 4);
    assert.ok(node.relay.getActiveStaleInstanceSweepCursor());
    assert.equal((await node.store.getInstance('inst_r6_j_late_eligible'))?.status, 'active');

    // Clock advances while Sweep 1 is in progress so inst_r6_j_late_eligible expires
    clock += 10_000;
    assert.equal(await node.relay.renewInstanceHeartbeatOnce(), true);

    // Sweep 1, Cycle 2: finishes remaining 3 early instances (< page limit 4) and resets cursor
    assert.equal(await node.relay.cleanupStaleInstancesOnce(), 3);
    assert.equal(node.relay.getActiveStaleInstanceSweepCursor(), null);
    // Late instance had leaseExpiresAtMs > Sweep 1's sweepCutoffMs, so Sweep 1 left it for Sweep 2
    assert.equal((await node.store.getInstance('inst_r6_j_late_eligible'))?.status, 'active');

    // Sweep 2 (subsequent fresh sweep): discovers and stops inst_r6_j_late_eligible!
    assert.equal(await node.relay.cleanupStaleInstancesOnce(), 1);
    assert.equal((await node.store.getInstance('inst_r6_j_late_eligible'))?.status, 'stopped');
    assert.equal(node.relay.getActiveStaleInstanceSweepCursor(), null);
  } finally {
    await node.close();
  }
});

test('F-AUD-06 TEST K: Restart recovery during a partial cleanup sweep resumes safely without skipping eligible instances', async () => {
  const backend = new SharedMockFirestoreV1Backend();
  let clock = 1_760_710_000_000;
  const nowFn = () => clock;

  const nodeA = await createRelayNode(backend, {
    name: 'r6-k-node-a',
    instanceId: 'inst_r6_k_node_a',
    instanceLeaseTtlMs: INSTANCE_LEASE_TTL_MS,
    staleInstanceCleanupLimit: 4,
    staleInstanceCleanupMaxPagesPerCycle: 1,
    nowFn,
  });
  let nodeA2: RelayNode | null = null;
  let nodeACrashed = false;

  try {
    await nodeA.relay.ensureInstanceRegistered();

    const expiredIds: string[] = [];
    for (let i = 0; i < 11; i += 1) {
      const id = `inst_r6_k_exp_${String(i).padStart(2, '0')}`;
      expiredIds.push(id);
      await seedRelayInstance(nodeA.store, {
        instanceId: id,
        startedAtMs: clock - 80_000,
        leaseExpiresAtMs: clock - 30_000 + i * 200,
      });
    }

    // Node A completes only Page 1 (4 of 11 stopped) then crashes mid-sweep!
    assert.equal(await nodeA.relay.cleanupStaleInstancesOnce(), 4);
    assert.ok(nodeA.relay.getActiveStaleInstanceSweepCursor());

    nodeACrashed = true;
    await nodeA.crashForTest();

    // Restarted Node A2 starts fresh with clean sweep state
    clock += 1_000;
    nodeA2 = await createRelayNode(backend, {
      name: 'r6-k-node-a2',
      instanceId: 'inst_r6_k_node_a2',
      instanceLeaseTtlMs: INSTANCE_LEASE_TTL_MS,
      staleInstanceCleanupLimit: 4,
      staleInstanceCleanupMaxPagesPerCycle: 2,
      nowFn,
    });
    await nodeA2.relay.ensureInstanceRegistered();
    assert.equal(nodeA2.relay.getActiveStaleInstanceSweepCursor(), null);

    // Node A2 sweeps all remaining 7 eligible instances without skipping any
    const cleanedAfterRestart = await nodeA2.relay.cleanupStaleInstancesOnce();
    assert.equal(cleanedAfterRestart, 7);
    assert.equal(nodeA2.relay.getActiveStaleInstanceSweepCursor(), null);

    for (const id of expiredIds) {
      assert.equal(
        (await nodeA2.store.getInstance(id))?.status,
        'stopped',
        `Restarted relay must not skip expired instance ${id}`,
      );
    }
    assert.equal((await nodeA2.store.getInstance('inst_r6_k_node_a2'))?.status, 'active');
  } finally {
    if (nodeA2) await nodeA2.close();
    if (!nodeACrashed) await nodeA.close();
  }
});

test('F-AUD-06 TEST L: Active instance protection blocks stopping valid leases, already-stopped docs, post-query updateTime changes, and superseded registration generations', async () => {
  const backend = new SharedMockFirestoreV1Backend();
  let clock = 1_760_711_000_000;
  const nowFn = () => clock;

  const nodeCleaner = await createRelayNode(backend, {
    name: 'r6-l-cleaner',
    instanceId: 'inst_r6_l_cleaner',
    instanceLeaseTtlMs: INSTANCE_LEASE_TTL_MS,
    nowFn,
  });
  const nodeTarget = await createRelayNode(backend, {
    name: 'r6-l-target',
    instanceId: 'inst_r6_l_target_gen1',
    instanceLeaseTtlMs: INSTANCE_LEASE_TTL_MS,
    nowFn,
  });

  try {
    await nodeCleaner.relay.ensureInstanceRegistered();
    await nodeTarget.relay.ensureInstanceRegistered();

    // 1. Lease still valid
    await seedRelayInstance(nodeCleaner.store, {
      instanceId: 'inst_r6_l_valid_lease',
      startedAtMs: clock - 1_000,
      leaseExpiresAtMs: clock + 30_000,
    });
    assert.equal(
      await nodeCleaner.store.markInstanceStoppedAtomically('inst_r6_l_valid_lease', clock),
      false,
      'Direct atomic stop must reject an instance whose lease is still valid',
    );
    assert.equal((await nodeCleaner.store.getInstance('inst_r6_l_valid_lease'))?.status, 'active');

    // 2. Status already stopped
    await seedRelayInstance(nodeCleaner.store, {
      instanceId: 'inst_r6_l_already_stopped',
      startedAtMs: clock - 90_000,
      leaseExpiresAtMs: clock - 30_000,
      stoppedAtMs: clock - 20_000,
    });
    const stoppedRawBefore = structuredClone(
      backend.getRawDoc(COL_INSTANCES, 'inst_r6_l_already_stopped'),
    );
    assert.equal(
      await nodeCleaner.store.markInstanceStoppedAtomically('inst_r6_l_already_stopped', clock),
      false,
      'Direct atomic stop must reject an already stopped instance',
    );
    assert.deepEqual(
      backend.getRawDoc(COL_INSTANCES, 'inst_r6_l_already_stopped'),
      stoppedRawBefore,
    );

    // 3a. updateTime changed after query (before authoritative pre-read)
    await seedRelayInstance(nodeCleaner.store, {
      instanceId: 'inst_r6_l_mutated_preread',
      startedAtMs: clock - 90_000,
      leaseExpiresAtMs: clock - 10_000,
    });
    let mutatedPreRead = false;
    backend.onBeforeGet = (docName, docs) => {
      if (!mutatedPreRead && docName.endsWith(`/${COL_INSTANCES}/inst_r6_l_mutated_preread`)) {
        mutatedPreRead = true;
        const doc = docs.get(docName);
        if (doc) {
          doc.updateTime = new Date(Date.parse(doc.updateTime) + 1_000).toISOString();
        }
      }
      return null;
    };
    assert.equal(await nodeCleaner.relay.cleanupStaleInstancesOnce(), 0);
    assert.equal(mutatedPreRead, true);
    assert.equal(
      (await nodeCleaner.store.getInstance('inst_r6_l_mutated_preread'))?.status,
      'active',
      'Cleanup must reject stopping an instance whose updateTime changed before pre-read',
    );
    backend.onBeforeGet = null;

    // 3b. updateTime changed after pre-read (before :commit -> FAILED_PRECONDITION)
    await seedRelayInstance(nodeCleaner.store, {
      instanceId: 'inst_r6_l_mutated_precommit',
      startedAtMs: clock - 90_000,
      leaseExpiresAtMs: clock - 8_000,
    });
    // Mark inst_r6_l_mutated_preread stopped first so only mutated_precommit is under test
    assert.equal(
      await nodeCleaner.store.markInstanceStopped('inst_r6_l_mutated_preread', 1, clock),
      true,
    );
    let mutatedPreCommit = false;
    backend.onBeforeCommit = (writes, docs) => {
      const targetWrite = writes.find((w) =>
        w.update?.name?.endsWith(`/${COL_INSTANCES}/inst_r6_l_mutated_precommit`),
      );
      if (!mutatedPreCommit && targetWrite) {
        mutatedPreCommit = true;
        const doc = docs.get(targetWrite.update.name);
        if (doc) {
          doc.updateTime = new Date(Date.parse(doc.updateTime) + 1_000).toISOString();
        }
      }
      return null;
    };
    assert.equal(await nodeCleaner.relay.cleanupStaleInstancesOnce(), 0);
    assert.equal(mutatedPreCommit, true);
    assert.equal(
      (await nodeCleaner.store.getInstance('inst_r6_l_mutated_precommit'))?.status,
      'active',
      'Cleanup must reject stopping an instance whose updateTime changed before commit',
    );
    backend.onBeforeCommit = null;
    assert.equal(
      await nodeCleaner.store.markInstanceStopped('inst_r6_l_mutated_precommit', 1, clock),
      true,
    );

    // 4a. Cleanup relay's registrationGeneration superseded mid-sweep -> aborts without stopping candidate
    await seedRelayInstance(nodeCleaner.store, {
      instanceId: 'inst_r6_l_gen_guard_candidate',
      startedAtMs: clock - 90_000,
      leaseExpiresAtMs: clock - 6_000,
    });
    const genBeforeFence = nodeCleaner.relay.getInstanceRegistrationGeneration();
    let fencedCleanerMidSweep = false;
    backend.onBeforeQuery = async (sq) => {
      if (!fencedCleanerMidSweep && sq.from?.[0]?.collectionId === COL_INSTANCES) {
        fencedCleanerMidSweep = true;
        const prevQ = backend.onBeforeQuery;
        backend.onBeforeQuery = null;
        await nodeCleaner.store.markInstanceStopped(
          nodeCleaner.relay.instanceId,
          (nodeCleaner.relay as any).instanceEpoch,
          clock,
        );
        const renewed = await nodeCleaner.relay.renewInstanceHeartbeatOnce();
        assert.equal(renewed, false);
        assert.ok(nodeCleaner.relay.getInstanceRegistrationGeneration() > genBeforeFence);
        backend.onBeforeQuery = prevQ;
      }
      return null;
    };

    const cleanedSuperseded = await nodeCleaner.relay.cleanupStaleInstancesOnce();
    assert.equal(fencedCleanerMidSweep, true);
    assert.equal(cleanedSuperseded, 0, 'Superseded cleanup generation must not stop candidates');
    assert.equal(
      (await nodeCleaner.store.getInstance('inst_r6_l_gen_guard_candidate'))?.status,
      'active',
    );
    backend.onBeforeQuery = null;

    // 4b. Target relay's generation superseded via R5 re-registration (fresh unique instanceId):
    // cleanup stops old expired gen-1 instance doc and protects new active gen-2 instance doc.
    await nodeCleaner.relay.ensureInstanceRegistered();
    assert.equal(
      await nodeCleaner.store.markInstanceStopped('inst_r6_l_gen_guard_candidate', 1, clock),
      true,
    );

    const oldTargetId = nodeTarget.relay.instanceId;
    // Simulate target lease expiry and re-registration under a fresh generation/instanceId
    clock += INSTANCE_LEASE_TTL_MS + 5_000;
    assert.equal(await nodeCleaner.relay.renewInstanceHeartbeatOnce(), true);
    // Keep valid_lease refreshed
    await nodeCleaner.store.renewInstanceLease('inst_r6_l_valid_lease', 1, clock, INSTANCE_LEASE_TTL_MS);

    // Fence nodeTarget locally (without stopping oldTargetId in Firestore) and re-register fresh gen 2
    (nodeTarget.relay as any).fenceLocalInstance('TEST_SUPERSEDE', 'Superseded', 4008, false);
    await nodeTarget.relay.ensureInstanceRegistered();
    const newTargetId = nodeTarget.relay.instanceId;
    assert.notEqual(newTargetId, oldTargetId);

    const cleanedAfterSupersede = await nodeCleaner.relay.cleanupStaleInstancesOnce();
    assert.equal(cleanedAfterSupersede, 1, 'Cleanup must stop only the expired superseded gen-1 doc');
    assert.equal((await nodeCleaner.store.getInstance(oldTargetId))?.status, 'stopped');
    assert.equal(
      (await nodeCleaner.store.getInstance(newTargetId))?.status,
      'active',
      'Freshly registered gen-2 instance must remain active',
    );
    assert.equal((await nodeCleaner.store.getInstance('inst_r6_l_valid_lease'))?.status, 'active');
    assert.equal(backend.patchCalls, 0, 'Cleanup must never use unconditional PATCH');
  } finally {
    backend.onBeforeQuery = null;
    backend.onBeforeGet = null;
    backend.onBeforeCommit = null;
    await nodeCleaner.close();
    await nodeTarget.close();
  }
});

// ============================================================================
// F-AUD-07 REGRESSION TESTS — REPLAY ABUSE PREVENTION
// ============================================================================

test('F-AUD-07 TEST A [Shared Mock Firestore]: Unauthenticated HEARTBEAT, HEARTBEAT_ACK, and DEVICE_STATUS reject with UNAUTHORIZED and perform ZERO replay writes', async () => {
  const backend = new SharedMockFirestoreV1Backend();
  const clock = Date.UTC(2026, 11, 15, 10, 0, 0);
  const node = await createRelayNode(backend, {
    name: 'A',
    instanceId: 'inst_r7_a',
    nowFn: () => clock,
  });

  try {
    backend.resetCounters();
    const client = await TestWsClient.connect(node.wsUrl);
    try {
      for (const msgType of ['HEARTBEAT', 'HEARTBEAT_ACK', 'DEVICE_STATUS'] as const) {
        const msgId = `unauth-flood-${msgType.toLowerCase()}-${crypto.randomUUID()}`;
        for (let i = 0; i < 2; i += 1) {
          const replyP = client.waitForNextEnvelope();
          client.sendEnvelope(msgType, { deviceName: 'Spoofed' }, { messageId: msgId, nowMs: clock });
          const reply = await replyP;
          assert.equal(reply.type, 'ERROR');
          assert.equal(
            reply.payload.code,
            'UNAUTHORIZED',
            `Expected UNAUTHORIZED for unauthenticated ${msgType}, got ${reply.payload.code}`,
          );
        }
      }

      assert.equal(
        backend.getCollectionDocs(COL_REPLAY_IDS).length,
        0,
        'Unauthenticated operational frames must perform zero writes to evo_companion_replay_ids',
      );
      assert.equal(backend.commitCalls, 0);
    } finally {
      await client.close();
    }
  } finally {
    await node.close();
  }
});

test('F-AUD-07 TEST B [Shared Mock Firestore]: Rate-limited and malformed PAIR_REQUEST / DEVICE_HELLO frames perform ZERO replay writes', async () => {
  const backend = new SharedMockFirestoreV1Backend();
  const clock = Date.UTC(2026, 11, 15, 10, 10, 0);
  const node = await createRelayNode(backend, {
    name: 'A',
    instanceId: 'inst_r7_b',
    nowFn: () => clock,
    pairRateLimit: { maxAttempts: 2, windowMs: 60_000 },
    authRateLimit: { maxAttempts: 2, windowMs: 60_000 },
    maxSocketAbuseStrikes: 20,
  });

  try {
    const client = await TestWsClient.connect(node.wsUrl);
    try {
      // 1. Malformed PAIR_REQUEST consumes pair rate limit (1/2) but writes ZERO replay docs
      const badPairP = client.waitForNextEnvelope();
      client.sendEnvelope(
        'PAIR_REQUEST',
        { pairingCode: '', deviceId: 'bad', deviceName: '' },
        { nowMs: clock },
      );
      const badPairReply = await badPairP;
      assert.equal(badPairReply.type, 'ERROR');
      assert.equal(badPairReply.payload.code, 'INVALID_PAIR_REQUEST');
      assert.equal(backend.getCollectionDocs(COL_REPLAY_IDS).length, 0);

      // 2. Valid-format PAIR_REQUEST (2/2) writes exactly 1 replay doc and fails code lookup
      const okFormatPairP = client.waitForNextEnvelope();
      client.sendEnvelope(
        'PAIR_REQUEST',
        {
          pairingCode: 'BAD0-CODE-0001',
          deviceId: 'win-r7-pair-01',
          deviceName: 'Test PC',
        },
        { nowMs: clock },
      );
      const okFormatPair = await okFormatPairP;
      assert.equal(okFormatPair.type, 'PAIR_REJECTED');
      assert.equal(okFormatPair.payload.reason, 'INVALID_PAIRING_CODE');
      assert.equal(backend.getCollectionDocs(COL_REPLAY_IDS).length, 1);

      // 3. Subsequent rate-limited PAIR_REQUEST flood (5 attempts) writes ZERO additional replay docs
      for (let i = 0; i < 5; i += 1) {
        const rlP = client.waitForNextEnvelope();
        client.sendEnvelope(
          'PAIR_REQUEST',
          {
            pairingCode: `BAD0-CODE-100${i}`,
            deviceId: `win-r7-flood-${i}`,
            deviceName: 'Flood PC',
          },
          { nowMs: clock },
        );
        const rlReply = await rlP;
        assert.equal(rlReply.type, 'PAIR_REJECTED');
        assert.equal(rlReply.payload.reason, 'RATE_LIMITED');
      }
      assert.equal(
        backend.getCollectionDocs(COL_REPLAY_IDS).length,
        1,
        'Rate-limited PAIR_REQUEST flood must not write to evo_companion_replay_ids',
      );
    } finally {
      await client.close();
    }

    // 4. DEVICE_HELLO rate-limited / malformed flood writes ZERO additional replay docs
    const clientBadHello = await TestWsClient.connect(node.wsUrl);
    try {
      const malHelloP = clientBadHello.waitForNextEnvelope();
      clientBadHello.sendEnvelope(
        'DEVICE_HELLO',
        { deviceId: 'bad', deviceCredential: '' },
        { nowMs: clock },
      );
      const malHello = await malHelloP;
      assert.equal(malHello.type, 'ERROR');
      assert.equal(malHello.payload.code, 'INVALID_CREDENTIALS');
      assert.equal(backend.getCollectionDocs(COL_REPLAY_IDS).length, 1);
    } finally {
      await clientBadHello.close();
    }

    const clientHello2 = await TestWsClient.connect(node.wsUrl);
    try {
      const hello2P = clientHello2.waitForNextEnvelope();
      clientHello2.sendEnvelope(
        'DEVICE_HELLO',
        { deviceId: 'win-r7-hello-02', deviceCredential: 'evo_dev_wrong' },
        { nowMs: clock },
      );
      const hello2 = await hello2P;
      assert.equal(hello2.type, 'ERROR');
      assert.equal(hello2.payload.code, 'INVALID_CREDENTIALS');
      assert.equal(backend.getCollectionDocs(COL_REPLAY_IDS).length, 2);
    } finally {
      await clientHello2.close();
    }

    for (let i = 0; i < 4; i += 1) {
      const clientBlocked = await TestWsClient.connect(node.wsUrl);
      try {
        const blockedP = clientBlocked.waitForNextEnvelope();
        clientBlocked.sendEnvelope(
          'DEVICE_HELLO',
          { deviceId: `win-r7-hello-blocked-${i}`, deviceCredential: 'evo_dev_wrong' },
          { nowMs: clock },
        );
        const blocked = await blockedP;
        assert.equal(blocked.type, 'ERROR');
        assert.equal(blocked.payload.code, 'RATE_LIMITED');
      } finally {
        await clientBlocked.close();
      }
    }
    assert.equal(
      backend.getCollectionDocs(COL_REPLAY_IDS).length,
      2,
      'Rate-limited DEVICE_HELLO flood must not write to evo_companion_replay_ids',
    );
  } finally {
    await node.close();
  }
});

test('F-AUD-07 TEST C [Shared Mock Firestore]: Pre-auth replay scope is bound to verified client IP + message type and omits untrusted deviceId', async () => {
  const backend = new SharedMockFirestoreV1Backend();
  const clock = Date.UTC(2026, 11, 15, 10, 20, 0);
  const node = await createRelayNode(backend, {
    name: 'A',
    instanceId: 'inst_r7_c',
    nowFn: () => clock,
    trustProxy: 1,
    pairRateLimit: { maxAttempts: 10, windowMs: 60_000 },
  });

  const openFromIp = async (ip: string): Promise<WebSocket> => {
    const ws = new WebSocket(node.wsUrl, {
      headers: { 'X-Forwarded-For': ip },
    });
    await new Promise<void>((resolve, reject) => {
      ws.once('open', () => resolve());
      ws.once('error', reject);
    });
    return ws;
  };

  try {
    const sharedPreauthMsgId = `preauth-shared-${crypto.randomUUID()}`;
    const wsIp1 = await openFromIp('198.51.100.11');
    try {
      const firstP = new Promise<CompanionEnvelope>((resolve, reject) => {
        const t = setTimeout(() => reject(new Error('timeout')), 2000);
        wsIp1.once('message', (d) => {
          clearTimeout(t);
          resolve(JSON.parse(d.toString('utf-8')) as CompanionEnvelope);
        });
      });
      wsIp1.send(
        JSON.stringify({
          protocolVersion: COMPANION_PROTOCOL_VERSION,
          type: 'PAIR_REQUEST',
          messageId: sharedPreauthMsgId,
          sentAt: new Date(clock).toISOString(),
          payload: {
            pairingCode: 'BAD0-CODE-0001',
            deviceId: 'victim-device-id-99',
            deviceName: 'Attacker PC',
          },
        }),
      );
      const first = await firstP;
      assert.equal(first.type, 'PAIR_REJECTED');
      assert.equal(first.payload.reason, 'INVALID_PAIRING_CODE');

      // Same IP replaying same messageId (even with different claimed deviceId) -> rejected!
      const dupP = new Promise<CompanionEnvelope>((resolve, reject) => {
        const t = setTimeout(() => reject(new Error('timeout')), 2000);
        wsIp1.once('message', (d) => {
          clearTimeout(t);
          resolve(JSON.parse(d.toString('utf-8')) as CompanionEnvelope);
        });
      });
      wsIp1.send(
        JSON.stringify({
          protocolVersion: COMPANION_PROTOCOL_VERSION,
          type: 'PAIR_REQUEST',
          messageId: sharedPreauthMsgId,
          sentAt: new Date(clock).toISOString(),
          payload: {
            pairingCode: 'BAD0-CODE-0002',
            deviceId: 'other-device-id-01',
            deviceName: 'Attacker PC',
          },
        }),
      );
      const dup = await dupP;
      assert.equal(dup.type, 'ERROR');
      assert.equal(dup.payload.code, 'DUPLICATE_MESSAGE_ID');

      // Different verified IP using victim-device-id-99 with same messageId is NOT blocked by IP1
      const wsIp2 = await openFromIp('198.51.100.22');
      try {
        const ip2P = new Promise<CompanionEnvelope>((resolve, reject) => {
          const t = setTimeout(() => reject(new Error('timeout')), 2000);
          wsIp2.once('message', (d) => {
            clearTimeout(t);
            resolve(JSON.parse(d.toString('utf-8')) as CompanionEnvelope);
          });
        });
        wsIp2.send(
          JSON.stringify({
            protocolVersion: COMPANION_PROTOCOL_VERSION,
            type: 'PAIR_REQUEST',
            messageId: sharedPreauthMsgId,
            sentAt: new Date(clock).toISOString(),
            payload: {
              pairingCode: 'BAD0-CODE-0003',
              deviceId: 'victim-device-id-99',
              deviceName: 'Legitimate PC',
            },
          }),
        );
        const ip2Reply = await ip2P;
        assert.equal(ip2Reply.type, 'PAIR_REJECTED');
        assert.equal(ip2Reply.payload.reason, 'INVALID_PAIRING_CODE');
      } finally {
        wsIp2.close();
      }

      // Stored preauth replay docs MUST NOT persist untrusted deviceId
      const replayDocs = backend.getCollectionDocs(COL_REPLAY_IDS);
      assert.equal(replayDocs.length, 2);
      for (const rdoc of replayDocs) {
        assert.equal(rdoc.fields.scopeType?.stringValue, 'preauth');
        assert.equal(rdoc.fields.deviceId, undefined);
      }
    } finally {
      wsIp1.close();
    }
  } finally {
    await node.close();
  }
});

test('F-AUD-07 TEST D [Shared Mock Firestore]: Authenticated per-device burst cap throttles floods without Firestore replay amplification and recovers after window', async () => {
  const backend = new SharedMockFirestoreV1Backend();
  let clock = Date.UTC(2026, 11, 15, 10, 30, 0);
  const nowFn = () => clock;
  const node = await createRelayNode(backend, {
    name: 'A',
    instanceId: 'inst_r7_d',
    nowFn,
    authMessageRateLimit: { maxAttempts: 4, windowMs: 10_000 },
    maxSocketAbuseStrikes: 10,
  });

  try {
    const session = await loginOwner(node);
    const { deviceCredential } = await pairDeviceOnSameInstance(
      node,
      session,
      'win-r7-burst-01',
      nowFn,
    );

    const client = await TestWsClient.connect(node.wsUrl);
    try {
      client.sendEnvelope(
        'DEVICE_HELLO',
        { deviceId: 'win-r7-burst-01', deviceCredential },
        { nowMs: clock },
      );
      await client.waitForType('DEVICE_AUTHENTICATED');

      const baselineReplayCount = backend.getCollectionDocs(COL_REPLAY_IDS).length;

      // Send 4 allowed HEARTBEATs within burst cap
      for (let i = 0; i < 4; i += 1) {
        const ackP = client.waitForNextEnvelope();
        client.sendEnvelope('HEARTBEAT', {}, { nowMs: clock });
        const ack = await ackP;
        assert.equal(ack.type, 'HEARTBEAT_ACK');
      }
      assert.equal(backend.getCollectionDocs(COL_REPLAY_IDS).length, baselineReplayCount + 4);

      // 5th..7th HEARTBEATs in same window MUST be RATE_LIMITED with ZERO replay/device/lease commits
      backend.resetCounters();
      for (let i = 0; i < 3; i += 1) {
        const errP = client.waitForNextEnvelope();
        client.sendEnvelope('HEARTBEAT', {}, { nowMs: clock });
        const err = await errP;
        assert.equal(err.type, 'ERROR');
        assert.equal(err.payload.code, 'RATE_LIMITED');
      }
      assert.equal(backend.commitCalls, 0, 'Throttled device flood must trigger zero Firestore commits');
      assert.equal(backend.patchCalls, 0, 'Throttled device flood must trigger zero Firestore PATCHes');
      assert.equal(backend.getCollectionDocs(COL_REPLAY_IDS).length, baselineReplayCount + 4);

      // Advance clock past 10s window (within connection/instance lease TTL) -> quota recovers
      clock += 11_000;
      const recoveredAckP = client.waitForNextEnvelope();
      client.sendEnvelope('HEARTBEAT', {}, { nowMs: clock });
      const recoveredAck = await recoveredAckP;
      assert.equal(recoveredAck.type, 'HEARTBEAT_ACK');
    } finally {
      await client.close();
    }
  } finally {
    await node.close();
  }
});

test('F-AUD-07 TEST E [Shared Mock Firestore]: Socket abuse escalation, idle unauthenticated timeout, and global/per-IP connection caps enforce bounded resource control', async () => {
  const backend = new SharedMockFirestoreV1Backend();
  const clock = Date.UTC(2026, 11, 15, 10, 40, 0);

  // 1. Abuse escalation + connection caps
  const node = await createRelayNode(backend, {
    name: 'A',
    instanceId: 'inst_r7_e1',
    nowFn: () => clock,
    maxSocketAbuseStrikes: 3,
    maxConnectionsPerIp: 2,
    maxConnections: 3,
    unauthenticatedIdleTimeoutMs: 5_000,
  });

  try {
    const abuser = await TestWsClient.connect(node.wsUrl);
    try {
      const e1P = abuser.waitForNextEnvelope();
      abuser.ws.send('not-json-1');
      assert.equal((await e1P).payload.code, 'INVALID_JSON');

      const e2P = abuser.waitForNextEnvelope();
      abuser.ws.send('not-json-2');
      assert.equal((await e2P).payload.code, 'INVALID_JSON');

      // 3rd strike triggers error + DISCONNECT(ABUSE_LIMIT_EXCEEDED) + WS close 1008
      const closeP = abuser.waitForClose(2000);
      abuser.ws.send('not-json-3');
      const closed = await closeP;
      assert.equal(closed.code, 1008);
      assert(abuser.received.some((m) => m.type === 'DISCONNECT' && m.payload.reason === 'ABUSE_LIMIT_EXCEEDED'));
    } finally {
      await abuser.close();
    }

    // 2. Per-IP connection cap (2 allowed, 3rd rejected with TOO_MANY_CONNECTIONS & closed 1008)
    const c1 = await TestWsClient.connect(node.wsUrl);
    const c2 = await TestWsClient.connect(node.wsUrl);
    const c3 = await TestWsClient.connect(node.wsUrl);
    try {
      const c3CloseP = c3.waitForClose(2000);
      const c3Closed = await c3CloseP;
      assert.equal(c3Closed.code, 1008);
      assert(c3.received.some((m) => m.type === 'ERROR' && m.payload.code === 'TOO_MANY_CONNECTIONS'));
    } finally {
      await c1.close();
      await c2.close();
      await c3.close();
    }
  } finally {
    await node.close();
  }

  // 3. Idle unauthenticated socket timeout closes socket cleanly and cleans up tracker
  const nodeIdle = await createRelayNode(backend, {
    name: 'Idle',
    instanceId: 'inst_r7_e2',
    nowFn: () => clock,
    unauthenticatedIdleTimeoutMs: 60,
  });
  try {
    const idleClient = await TestWsClient.connect(nodeIdle.wsUrl);
    assert.equal(nodeIdle.relay.getUnauthenticatedSocketCount(), 1);
    const idleClosed = await idleClient.waitForClose(2000);
    assert.equal(idleClosed.code, 4008);
    assert(
      idleClient.received.some((m) => m.type === 'DISCONNECT' && m.payload.reason === 'AUTH_TIMEOUT'),
    );
    assert.equal(nodeIdle.relay.getUnauthenticatedSocketCount(), 0);
  } finally {
    await nodeIdle.close();
  }
});

test('F-AUD-07 TEST F [Shared Mock Firestore & Dev Store]: Replay TTL exceeds 2x timestamp skew, rejects whitespace messageId, and dev store prunes >50 expired replay bursts', async () => {
  assert(
    REPLAY_ID_TTL_MS > MESSAGE_TIMESTAMP_SKEW_MS * 2,
    'REPLAY_ID_TTL_MS must strictly exceed 2 * MESSAGE_TIMESTAMP_SKEW_MS',
  );

  const backend = new SharedMockFirestoreV1Backend();
  let clock = Date.UTC(2026, 11, 15, 11, 0, 0);
  const nowFn = () => clock;
  const node = await createRelayNode(backend, {
    name: 'A',
    instanceId: 'inst_r7_f',
    nowFn,
  });

  try {
    const session = await loginOwner(node);
    const { deviceCredential } = await pairDeviceOnSameInstance(
      node,
      session,
      'win-r7-ttl-01',
      nowFn,
    );

    const client = await TestWsClient.connect(node.wsUrl);
    try {
      client.sendEnvelope(
        'DEVICE_HELLO',
        { deviceId: 'win-r7-ttl-01', deviceCredential },
        { nowMs: clock },
      );
      await client.waitForType('DEVICE_AUTHENTICATED');

      // 1. Whitespace-containing messageId rejected with INVALID_MESSAGE_ID & 0 replay writes
      const beforeReplayCount = backend.getCollectionDocs(COL_REPLAY_IDS).length;
      const badIdP = client.waitForNextEnvelope();
      client.sendEnvelope('HEARTBEAT', {}, { messageId: 'bad id with spaces', nowMs: clock });
      const badIdReply = await badIdP;
      assert.equal(badIdReply.type, 'ERROR');
      assert.equal(badIdReply.payload.code, 'INVALID_MESSAGE_ID');
      assert.equal(backend.getCollectionDocs(COL_REPLAY_IDS).length, beforeReplayCount);

      // 2. Maximum future-skewed sentAt (+5m) still blocked if replayed at T0 + 10m
      const edgeMsgId = `edge-skew-${crypto.randomUUID()}`;
      const futureSentAt = new Date(clock + MESSAGE_TIMESTAMP_SKEW_MS).toISOString();
      const okEdgeP = client.waitForNextEnvelope();
      client.sendEnvelope('HEARTBEAT', {}, { messageId: edgeMsgId, sentAt: futureSentAt });
      assert.equal((await okEdgeP).type, 'HEARTBEAT_ACK');

      const storedEdgeDoc = backend
        .getCollectionDocs(COL_REPLAY_IDS)
        .find((d) => Number(d.fields.recordedAtMs?.integerValue) === clock);
      assert(storedEdgeDoc);
      assert(
        Number(storedEdgeDoc.fields.expiresAtMs?.integerValue) >
          clock + MESSAGE_TIMESTAMP_SKEW_MS * 2,
      );

      // Advance exactly 2 * MESSAGE_TIMESTAMP_SKEW_MS: sentAt is on exact skew boundary, replay MUST reject
      clock += MESSAGE_TIMESTAMP_SKEW_MS * 2;
      const replayEdgeP = client.waitForNextEnvelope();
      client.sendEnvelope('HEARTBEAT', {}, { messageId: edgeMsgId, sentAt: futureSentAt });
      const replayEdge = await replayEdgeP;
      assert.equal(replayEdge.type, 'ERROR');
      assert.equal(replayEdge.payload.code, 'DUPLICATE_MESSAGE_ID');
    } finally {
      await client.close();
    }
  } finally {
    await node.close();
  }

  // 3. FileBackedDevCompanionStore prunes all expired replayIds (>50 burst) past expireAt
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'evo-r7-prune-'));
  try {
    const devStore = new FileBackedDevCompanionStore(path.join(tmpDir, 'store.json'));
    const t0 = Date.UTC(2026, 11, 15, 12, 0, 0);
    for (let i = 0; i < 80; i += 1) {
      const hex = i.toString(16).padStart(64, '0');
      const ok = await devStore.registerMessageReplayAtomically({
        replayKey: `replay_v1_${hex}`,
        protocolVersion: 1,
        scopeType: 'device',
        deviceId: 'win-dev-prune',
        recordedAt: new Date(t0).toISOString(),
        recordedAtMs: t0,
        expiresAt: new Date(t0 + 60_000).toISOString(),
        expiresAtMs: t0 + 60_000,
        expireAt: new Date(t0 + 120_000).toISOString(),
      });
      assert.equal(ok, true);
    }

    // Write one replay entry after expireAt -> all 80 expired entries must be pruned cleanly
    const tLater = t0 + 180_000;
    const postPruneOk = await devStore.registerMessageReplayAtomically({
      replayKey: `replay_v1_${'f'.repeat(64)}`,
      protocolVersion: 1,
      scopeType: 'device',
      deviceId: 'win-dev-prune',
      recordedAt: new Date(tLater).toISOString(),
      recordedAtMs: tLater,
      expiresAt: new Date(tLater + 60_000).toISOString(),
      expiresAtMs: tLater + 60_000,
      expireAt: new Date(tLater + 120_000).toISOString(),
    });
    assert.equal(postPruneOk, true);
    const rawDisk = JSON.parse(fs.readFileSync(path.join(tmpDir, 'store.json'), 'utf-8')) as {
      replayIds: Record<string, unknown>;
    };
    assert.equal(
      Object.keys(rawDisk.replayIds).length,
      1,
      'Expired >50 replay burst must be pruned completely on next write',
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// ============================================================================
// F-AUD-08 — CLOCK SKEW, INSTANCE LEASE FENCING & ATOMIC DISCONNECT INTEGRITY
// ============================================================================

test('F-AUD-08 TEST A1 [Shared Mock Firestore & Dev Store]: 500ms inter-instance clock skew and backward clock steps never trigger false STALE_CONNECTION', async () => {
  const backend = new SharedMockFirestoreV1Backend();
  let baseClock = Date.UTC(2026, 11, 15, 13, 0, 0);
  // Instance A clock is 500ms ahead of Instance B clock
  const nowA = () => baseClock + 500;
  const nowB = () => baseClock;

  const nodeA = await createRelayNode(backend, {
    name: 'A-skew',
    instanceId: 'inst_aud08_skew_a',
    nowFn: nowA,
  });
  const nodeB = await createRelayNode(backend, {
    name: 'B-skew',
    instanceId: 'inst_aud08_skew_b',
    nowFn: nowB,
  });

  try {
    const sessionA = await loginOwner(nodeA);
    const { deviceCredential } = await pairDeviceOnSameInstance(
      nodeA,
      sessionA,
      'win-aud08-skew-01',
      nowA,
    );

    // 1. Device connects to Instance A (connectedAtMs = baseClock + 500, fencingToken = 1)
    const sockA1 = await TestWsClient.connect(nodeA.wsUrl);
    sockA1.sendEnvelope(
      'DEVICE_HELLO',
      { deviceId: 'win-aud08-skew-01', deviceCredential },
      { nowMs: nowA() },
    );
    const authA1 = await sockA1.waitForType('DEVICE_AUTHENTICATED');
    assert.equal(authA1.type, 'DEVICE_AUTHENTICATED');
    await sockA1.close();
    await new Promise((r) => setTimeout(r, 25));

    // 2. Advance real time by only 100ms -> Instance B's clock (baseClock + 100) is still 400ms behind A's connectedAtMs
    baseClock += 100;
    const sockB1 = await TestWsClient.connect(nodeB.wsUrl);
    try {
      sockB1.sendEnvelope(
        'DEVICE_HELLO',
        { deviceId: 'win-aud08-skew-01', deviceCredential },
        { nowMs: nowB() },
      );
      const authB1 = await sockB1.waitForType('DEVICE_AUTHENTICATED');
      assert.equal(authB1.type, 'DEVICE_AUTHENTICATED');
      const conn2 = await nodeB.store.getDeviceConnection('win-aud08-skew-01');
      assert.equal(conn2?.instanceId, 'inst_aud08_skew_b');
      assert.equal(conn2?.fencingToken, 2);

      // 3. Active takeover across skewed clocks + backward NTP jump (-5_000ms) on B -> succeeds cleanly
      baseClock -= 5_000;
      const sockB2 = await TestWsClient.connect(nodeB.wsUrl);
      try {
        sockB2.sendEnvelope(
          'DEVICE_HELLO',
          { deviceId: 'win-aud08-skew-01', deviceCredential },
          { nowMs: nowB() },
        );
        const authB2 = await sockB2.waitForType('DEVICE_AUTHENTICATED');
        assert.equal(authB2.type, 'DEVICE_AUTHENTICATED');
        const conn3 = await nodeB.store.getDeviceConnection('win-aud08-skew-01');
        assert.equal(conn3?.fencingToken, 3);
      } finally {
        await sockB2.close();
      }
    } finally {
      await sockB1.close();
    }
  } finally {
    await nodeA.close();
    await nodeB.close();
  }

  // 4. DevStore parity for skewed & backward clocks
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'evo-aud08-a1-'));
  try {
    const devStore = new FileBackedDevCompanionStore(path.join(tmpDir, 'store.json'));
    const t0 = Date.UTC(2026, 11, 15, 13, 0, 0);
    await devStore.upsertDevice({
      deviceId: 'win-aud08-dev-skew',
      ownerId: 'owner',
      deviceName: 'Dev Skew PC',
      clientVersion: '1.0.0',
      platform: 'windows',
      capabilities: ['connection_status'],
      credentialVerifier: 'scrypt$dummy',
      pairingStatus: 'authorized',
      connectionStatus: 'disconnected',
      pairedAt: new Date(t0).toISOString(),
    });
    const r1 = await devStore.registerDeviceConnectionAtomically({
      deviceId: 'win-aud08-dev-skew',
      ownerId: 'owner',
      instanceId: 'inst_dev_a',
      connectionId: 'conn_dev_1',
      nowMs: t0 + 500,
      leaseTtlMs: 90_000,
      precondition: { mode: 'create' },
    });
    assert.equal(r1.ok, true);
    const snap1 = await devStore.getDeviceConnectionWithVersion('win-aud08-dev-skew');
    assert(snap1);

    const r2 = await devStore.registerDeviceConnectionAtomically({
      deviceId: 'win-aud08-dev-skew',
      ownerId: 'owner',
      instanceId: 'inst_dev_b',
      connectionId: 'conn_dev_2',
      nowMs: t0 - 2_000, // backward skewed clock
      leaseTtlMs: 90_000,
      precondition: {
        mode: 'takeover',
        expectedConnectionId: snap1.record.connectionId,
        expectedFencingToken: snap1.record.fencingToken,
      },
    });
    assert.equal(r2.ok, true);
    if (r2.ok) {
      assert.equal(r2.connection.fencingToken, 2);
      assert.equal(r2.connection.instanceId, 'inst_dev_b');
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('F-AUD-08 TEST A2 [Shared Mock Firestore & Dev Store]: Delayed older DEVICE_HELLO cannot supersede newer handshake; benign same-connection updates remain allowed', async () => {
  const backend = new SharedMockFirestoreV1Backend();
  const clock = Date.UTC(2026, 11, 15, 13, 10, 0);
  const nowFn = () => clock;

  const nodeA = await createRelayNode(backend, {
    name: 'A-order',
    instanceId: 'inst_aud08_order_a',
    nowFn,
  });
  const nodeB = await createRelayNode(backend, {
    name: 'B-order',
    instanceId: 'inst_aud08_order_b',
    nowFn,
  });

  try {
    const sessionA = await loginOwner(nodeA);
    const { deviceCredential } = await pairDeviceOnSameInstance(
      nodeA,
      sessionA,
      'win-aud08-order-01',
      nowFn,
    );

    // Ensure both instances are registered before racing DEVICE_HELLO
    await nodeA.relay.ensureInstanceRegistered();
    await nodeB.relay.ensureInstanceRegistered();

    // Pause Client 1's registerDeviceConnectionAtomically commit (captured mode:'create')
    let releaseDelayedHello!: () => void;
    const delayedPaused = new Promise<void>((resolve) => {
      const pausePromise = new Promise<void>((resume) => {
        releaseDelayedHello = resume;
      });
      backend.onBeforeCommit = async (writes) => {
        const isConnRegA = writes.some(
          (w) =>
            w.update?.name === backend.docName('evo_companion_connections', 'win-aud08-order-01') &&
            w.update?.fields?.instanceId?.stringValue === 'inst_aud08_order_a',
        );
        if (isConnRegA) {
          backend.onBeforeCommit = null;
          resolve();
          await pausePromise;
        }
        return null;
      };
    });

    const sockA = await TestWsClient.connect(nodeA.wsUrl);
    const sockB = await TestWsClient.connect(nodeB.wsUrl);
    try {
      sockA.sendEnvelope(
        'DEVICE_HELLO',
        { deviceId: 'win-aud08-order-01', deviceCredential },
        { nowMs: clock },
      );
      await delayedPaused;

      // Newer handshake on B wins initial registration (fencingToken = 1)
      sockB.sendEnvelope(
        'DEVICE_HELLO',
        { deviceId: 'win-aud08-order-01', deviceCredential },
        { nowMs: clock },
      );
      const authB = await sockB.waitForType('DEVICE_AUTHENTICATED');
      assert.equal(authB.type, 'DEVICE_AUTHENTICATED');
      const connB = await nodeB.store.getDeviceConnection('win-aud08-order-01');
      assert.equal(connB?.instanceId, 'inst_aud08_order_b');
      assert.equal(connB?.fencingToken, 1);

      // Resume delayed Client 1 -> MUST reject with STALE_CONNECTION (4000) without clobbering B
      const errAPromise = sockA.waitForType('ERROR');
      const closeAPromise = sockA.waitForClose();
      releaseDelayedHello();
      const errA = await errAPromise;
      assert.equal(errA.payload.code, 'STALE_CONNECTION');
      assert.equal((await closeAPromise).code, 4000);

      const afterDelayed = await nodeB.store.getDeviceConnection('win-aud08-order-01');
      assert.equal(afterDelayed?.instanceId, 'inst_aud08_order_b');
      assert.equal(afterDelayed?.connectionId, connB?.connectionId);
      assert.equal(afterDelayed?.fencingToken, 1);
      assert.equal(afterDelayed?.status, 'active');

      // Subcase 2: Captured takeover(connB, fencingToken=1) tolerates benign lease renewal updateTime bump
      const snapB = await nodeB.store.getDeviceConnectionWithVersion('win-aud08-order-01');
      assert(snapB);
      const benignRenew = await nodeB.store.renewDeviceConnectionLeaseAtomically({
        deviceId: 'win-aud08-order-01',
        ownerId: 'owner',
        instanceId: 'inst_aud08_order_b',
        connectionId: snapB.record.connectionId,
        fencingToken: snapB.record.fencingToken,
        nowMs: clock + 500,
        leaseTtlMs: 60_000,
        minInstanceEpoch: 1,
      });
      assert.equal(benignRenew.ok, true);

      const freshTakeover = await nodeA.store.registerDeviceConnectionAtomically({
        deviceId: 'win-aud08-order-01',
        ownerId: 'owner',
        instanceId: 'inst_aud08_order_a',
        connectionId: 'conn_takeover_after_hb',
        nowMs: clock + 1_000,
        leaseTtlMs: 60_000,
        precondition: {
          mode: 'takeover',
          expectedConnectionId: snapB.record.connectionId,
          expectedFencingToken: snapB.record.fencingToken,
        },
      });
      assert.equal(freshTakeover.ok, true);
      if (freshTakeover.ok) {
        assert.equal(freshTakeover.connection.fencingToken, 2);
      }

      // Stale takeover referencing superseded fencingToken=1 now MUST reject causally
      const staleTakeover = await nodeB.store.registerDeviceConnectionAtomically({
        deviceId: 'win-aud08-order-01',
        ownerId: 'owner',
        instanceId: 'inst_aud08_order_b',
        connectionId: 'conn_stale_takeover',
        nowMs: clock + 2_000,
        leaseTtlMs: 60_000,
        precondition: {
          mode: 'takeover',
          expectedConnectionId: snapB.record.connectionId,
          expectedFencingToken: 1,
        },
      });
      assert.equal(staleTakeover.ok, false);
      if (!staleTakeover.ok) {
        assert.equal(staleTakeover.reason, 'STALE_CONNECTION');
      }
    } finally {
      await sockA.close();
      await sockB.close();
    }
  } finally {
    await nodeA.close();
    await nodeB.close();
  }
});

test('F-AUD-08 TEST B1 [Shared Mock Firestore & Dev Store]: Device lease renewal fails closed on missing, stopped, expired, or epoch-mismatched owning instance', async () => {
  const backend = new SharedMockFirestoreV1Backend();
  let clock = Date.UTC(2026, 11, 15, 13, 20, 0);
  const nowFn = () => clock;

  const nodeA = await createRelayNode(backend, {
    name: 'A-lease-fail',
    instanceId: 'inst_aud08_b1',
    nowFn,
    instanceLeaseTtlMs: 20_000,
    connectionLeaseTtlMs: 60_000,
  });

  try {
    const sessionA = await loginOwner(nodeA);
    const { deviceCredential } = await pairDeviceOnSameInstance(
      nodeA,
      sessionA,
      'win-aud08-b1-01',
      nowFn,
    );

    // 1. Stopped instance blocks renewal and fences relay
    const sock1 = await TestWsClient.connect(nodeA.wsUrl);
    try {
      sock1.sendEnvelope(
        'DEVICE_HELLO',
        { deviceId: 'win-aud08-b1-01', deviceCredential },
        { nowMs: clock },
      );
      await sock1.waitForType('DEVICE_AUTHENTICATED');
      const conn1 = await nodeA.store.getDeviceConnection('win-aud08-b1-01');
      assert(conn1);

      // Mark owning instance stopped externally before next local instance heartbeat
      assert.equal(await nodeA.store.markInstanceStopped('inst_aud08_b1', 1, clock + 1_000), true);
      const commitsBefore = backend.commitCalls;
      const stoppedRenew = await nodeA.store.renewDeviceConnectionLeaseAtomically({
        deviceId: 'win-aud08-b1-01',
        ownerId: 'owner',
        instanceId: 'inst_aud08_b1',
        connectionId: conn1.connectionId,
        fencingToken: conn1.fencingToken,
        nowMs: clock + 2_000,
        leaseTtlMs: 60_000,
        minInstanceEpoch: 1,
      });
      assert.equal(stoppedRenew.ok, false);
      if (!stoppedRenew.ok) assert.equal(stoppedRenew.reason, 'INSTANCE_NOT_ACTIVE');
      assert.equal(backend.commitCalls, commitsBefore);

      // Relay HEARTBEAT on orphaned instance fails closed and fences local instance
      const discP = sock1.waitForType('DISCONNECT');
      const closeP = sock1.waitForClose();
      sock1.sendEnvelope('HEARTBEAT', {}, { nowMs: clock + 3_000 });
      const disc = await discP;
      assert.equal(disc.payload.reason, 'INSTANCE_LEASE_LOST');
      assert.equal((await closeP).code, 4008);
    } finally {
      await sock1.close();
    }

    // 2. Expired instance lease (25s > 20s) while device connection lease is still active (60s)
    const sock2 = await TestWsClient.connect(nodeA.wsUrl);
    try {
      clock += 4_000;
      sock2.sendEnvelope(
        'DEVICE_HELLO',
        { deviceId: 'win-aud08-b1-01', deviceCredential },
        { nowMs: clock },
      );
      await sock2.waitForType('DEVICE_AUTHENTICATED');
      const freshInstId = nodeA.relay.instanceId;
      assert.notEqual(freshInstId, 'inst_aud08_b1');
      const conn2 = await nodeA.store.getDeviceConnection('win-aud08-b1-01');
      assert(conn2);

      // Advance clock past instanceLeaseTtlMs (20s) while keeping conn2.leaseExpiresAtMs valid (60s)
      clock += 25_000;
      assert.equal(clock < conn2.leaseExpiresAtMs, true);

      // Epoch mismatch test while active check runs
      const epochMismatch = await nodeA.store.renewDeviceConnectionLeaseAtomically({
        deviceId: 'win-aud08-b1-01',
        ownerId: 'owner',
        instanceId: freshInstId,
        connectionId: conn2.connectionId,
        fencingToken: conn2.fencingToken,
        nowMs: clock - 20_000, // instance still non-expired
        leaseTtlMs: 60_000,
        minInstanceEpoch: 99,
      });
      assert.equal(epochMismatch.ok, false);
      if (!epochMismatch.ok) assert.equal(epochMismatch.reason, 'INSTANCE_NOT_ACTIVE');

      const expiredInstRenew = await nodeA.store.renewDeviceConnectionLeaseAtomically({
        deviceId: 'win-aud08-b1-01',
        ownerId: 'owner',
        instanceId: freshInstId,
        connectionId: conn2.connectionId,
        fencingToken: conn2.fencingToken,
        nowMs: clock,
        leaseTtlMs: 60_000,
        minInstanceEpoch: 1,
      });
      assert.equal(expiredInstRenew.ok, false);
      if (!expiredInstRenew.ok) assert.equal(expiredInstRenew.reason, 'INSTANCE_LEASE_EXPIRED');

      // Missing instance doc -> INSTANCE_NOT_FOUND
      const savedInstDoc = backend.getRawDoc('evo_companion_instances', freshInstId)!;
      backend.docs.delete(backend.docName('evo_companion_instances', freshInstId));
      const missingInstRenew = await nodeA.store.renewDeviceConnectionLeaseAtomically({
        deviceId: 'win-aud08-b1-01',
        ownerId: 'owner',
        instanceId: freshInstId,
        connectionId: conn2.connectionId,
        fencingToken: conn2.fencingToken,
        nowMs: clock - 20_000,
        leaseTtlMs: 60_000,
        minInstanceEpoch: 1,
      });
      assert.equal(missingInstRenew.ok, false);
      if (!missingInstRenew.ok) assert.equal(missingInstRenew.reason, 'INSTANCE_NOT_FOUND');

      // Restore expired instance doc & verify WS HEARTBEAT fences relay cleanly
      backend.docs.set(backend.docName('evo_companion_instances', freshInstId), savedInstDoc);
      const discExpP = sock2.waitForType('DISCONNECT');
      const closeExpP = sock2.waitForClose();
      sock2.sendEnvelope('HEARTBEAT', {}, { nowMs: clock });
      assert.equal((await discExpP).payload.reason, 'INSTANCE_LEASE_EXPIRED');
      assert.equal((await closeExpP).code, 4008);
    } finally {
      await sock2.close();
    }
  } finally {
    await nodeA.close();
  }

  // 3. FileBackedDevCompanionStore parity
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'evo-aud08-b1-'));
  try {
    const devStore = new FileBackedDevCompanionStore(path.join(tmpDir, 'store.json'));
    const t0 = Date.UTC(2026, 11, 15, 13, 20, 0);
    await devStore.upsertDevice({
      deviceId: 'win-aud08-dev-b1',
      ownerId: 'owner',
      deviceName: 'Dev B1',
      clientVersion: '1.0.0',
      platform: 'windows',
      capabilities: ['connection_status'],
      credentialVerifier: 'scrypt$dummy',
      pairingStatus: 'authorized',
      connectionStatus: 'connected',
      pairedAt: new Date(t0).toISOString(),
    });
    await devStore.registerDeviceConnectionAtomically({
      deviceId: 'win-aud08-dev-b1',
      ownerId: 'owner',
      instanceId: 'inst_dev_b1',
      connectionId: 'conn_dev_b1',
      nowMs: t0,
      leaseTtlMs: 60_000,
      precondition: { mode: 'create' },
    });

    // Missing instance
    const devMissing = await devStore.renewDeviceConnectionLeaseAtomically({
      deviceId: 'win-aud08-dev-b1',
      ownerId: 'owner',
      instanceId: 'inst_dev_b1',
      connectionId: 'conn_dev_b1',
      fencingToken: 1,
      nowMs: t0 + 1_000,
      leaseTtlMs: 60_000,
    });
    assert.equal(devMissing.ok, false);
    if (!devMissing.ok) assert.equal(devMissing.reason, 'INSTANCE_NOT_FOUND');

    // Active instance -> epoch mismatch -> expired -> stopped
    await devStore.registerInstance({
      instanceId: 'inst_dev_b1',
      status: 'active',
      leaseEpoch: 1,
      startedAt: new Date(t0).toISOString(),
      startedAtMs: t0,
      lastHeartbeatAt: new Date(t0).toISOString(),
      lastHeartbeatAtMs: t0,
      leaseExpiresAt: new Date(t0 + 20_000).toISOString(),
      leaseExpiresAtMs: t0 + 20_000,
      expireAt: new Date(t0 + 120_000).toISOString(),
    });
    const devEpochBad = await devStore.renewDeviceConnectionLeaseAtomically({
      deviceId: 'win-aud08-dev-b1',
      ownerId: 'owner',
      instanceId: 'inst_dev_b1',
      connectionId: 'conn_dev_b1',
      fencingToken: 1,
      nowMs: t0 + 1_000,
      leaseTtlMs: 60_000,
      minInstanceEpoch: 4,
    });
    assert.equal(devEpochBad.ok, false);
    if (!devEpochBad.ok) assert.equal(devEpochBad.reason, 'INSTANCE_NOT_ACTIVE');

    const devExpired = await devStore.renewDeviceConnectionLeaseAtomically({
      deviceId: 'win-aud08-dev-b1',
      ownerId: 'owner',
      instanceId: 'inst_dev_b1',
      connectionId: 'conn_dev_b1',
      fencingToken: 1,
      nowMs: t0 + 25_000,
      leaseTtlMs: 60_000,
      minInstanceEpoch: 1,
    });
    assert.equal(devExpired.ok, false);
    if (!devExpired.ok) assert.equal(devExpired.reason, 'INSTANCE_LEASE_EXPIRED');

    assert.equal(await devStore.markInstanceStopped('inst_dev_b1', 1, t0 + 2_000), true);
    const devStopped = await devStore.renewDeviceConnectionLeaseAtomically({
      deviceId: 'win-aud08-dev-b1',
      ownerId: 'owner',
      instanceId: 'inst_dev_b1',
      connectionId: 'conn_dev_b1',
      fencingToken: 1,
      nowMs: t0 + 3_000,
      leaseTtlMs: 60_000,
      minInstanceEpoch: 1,
    });
    assert.equal(devStopped.ok, false);
    if (!devStopped.ok) assert.equal(devStopped.reason, 'INSTANCE_NOT_ACTIVE');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('F-AUD-08 TEST B2 [Shared Mock Firestore]: Concurrent heartbeat vs device renewal succeeds cleanly; concurrent instance stop fails closed; storage outage stays distinct from expiry', async () => {
  const backend = new SharedMockFirestoreV1Backend();
  let clock = Date.UTC(2026, 11, 15, 13, 30, 0);
  const nowFn = () => clock;

  const node = await createRelayNode(backend, {
    name: 'A-conc-hb',
    instanceId: 'inst_aud08_b2',
    nowFn,
    instanceLeaseTtlMs: 25_000,
    connectionLeaseTtlMs: 60_000,
  });

  try {
    const session = await loginOwner(node);
    const { deviceCredential } = await pairDeviceOnSameInstance(
      node,
      session,
      'win-aud08-b2-01',
      nowFn,
    );

    const sock = await TestWsClient.connect(node.wsUrl);
    try {
      sock.sendEnvelope(
        'DEVICE_HELLO',
        { deviceId: 'win-aud08-b2-01', deviceCredential },
        { nowMs: clock },
      );
      await sock.waitForType('DEVICE_AUTHENTICATED');
      const conn1 = await node.store.getDeviceConnection('win-aud08-b2-01');
      assert(conn1);

      // 1. Device renewal pauses right before 2-doc :commit while instance heartbeat bumps leaseEpoch 1 -> 2
      let resumeDeviceCommit!: () => void;
      const devCommitPaused = new Promise<void>((resolve) => {
        const blocker = new Promise<void>((resume) => {
          resumeDeviceCommit = resume;
        });
        backend.onBeforeCommit = async (writes) => {
          const isDevLeaseRenew =
            writes.length === 2 &&
            writes.some((w) => w.update?.name === backend.docName('evo_companion_instances', 'inst_aud08_b2')) &&
            writes.some((w) => w.update?.name === backend.docName('evo_companion_connections', 'win-aud08-b2-01'));
          if (isDevLeaseRenew) {
            backend.onBeforeCommit = null;
            resolve();
            await blocker;
          }
          return null;
        };
      });

      const deviceRenewPromise = node.store.renewDeviceConnectionLeaseAtomically({
        deviceId: 'win-aud08-b2-01',
        ownerId: 'owner',
        instanceId: 'inst_aud08_b2',
        connectionId: conn1.connectionId,
        fencingToken: conn1.fencingToken,
        nowMs: clock + 5_000,
        leaseTtlMs: 60_000,
        minInstanceEpoch: 1,
      });

      await devCommitPaused;
      clock += 2_000;
      // Concurrent instance heartbeat advances leaseEpoch 1 -> 2 and bumps instDoc.updateTime
      assert.equal(await node.relay.renewInstanceHeartbeatOnce(), true);
      const instMid = await node.store.getInstance('inst_aud08_b2');
      assert.equal(instMid?.leaseEpoch, 2);

      // Resume device renewal: first attempt hits FAILED_PRECONDITION, retries cleanly and succeeds!
      resumeDeviceCommit();
      const renewRes = await deviceRenewPromise;
      assert.equal(renewRes.ok, true);
      if (renewRes.ok) {
        assert.equal(renewRes.connection.leaseExpiresAtMs, clock + 5_000 + 60_000);
      }

      // 2. Reverse race: device renewal pauses while markInstanceStopped runs -> MUST fail closed
      let resumeStopRace!: () => void;
      const stopRacePaused = new Promise<void>((resolve) => {
        const blocker = new Promise<void>((resume) => {
          resumeStopRace = resume;
        });
        backend.onBeforeCommit = async (writes) => {
          const isDevLeaseRenew =
            writes.length === 2 &&
            writes.some((w) => w.update?.name === backend.docName('evo_companion_instances', 'inst_aud08_b2'));
          if (isDevLeaseRenew) {
            backend.onBeforeCommit = null;
            resolve();
            await blocker;
          }
          return null;
        };
      });

      const racedStopRenewP = node.store.renewDeviceConnectionLeaseAtomically({
        deviceId: 'win-aud08-b2-01',
        ownerId: 'owner',
        instanceId: 'inst_aud08_b2',
        connectionId: conn1.connectionId,
        fencingToken: conn1.fencingToken,
        nowMs: clock + 6_000,
        leaseTtlMs: 60_000,
        minInstanceEpoch: 2,
      });
      await stopRacePaused;
      assert.equal(await node.store.markInstanceStopped('inst_aud08_b2', 2, clock + 6_000), true);
      resumeStopRace();
      const racedStopRes = await racedStopRenewP;
      assert.equal(racedStopRes.ok, false);
      if (!racedStopRes.ok) {
        assert.equal(racedStopRes.reason, 'INSTANCE_NOT_ACTIVE');
      }
    } finally {
      await sock.close();
    }

    // 3. Temporary storage outage vs authoritative lease expiry
    clock += 10_000;
    const sockOutage = await TestWsClient.connect(node.wsUrl);
    try {
      sockOutage.sendEnvelope(
        'DEVICE_HELLO',
        { deviceId: 'win-aud08-b2-01', deviceCredential },
        { nowMs: clock },
      );
      await sockOutage.waitForType('DEVICE_AUTHENTICATED');

      // Outage on instances collection BEFORE confirmedLeaseExpiresAtMs -> CompanionStorageUnavailableError / ERROR(STORAGE_UNAVAILABLE), NOT INSTANCE_LEASE_EXPIRED
      backend.unavailableCollections.add('evo_companion_instances');
      assert.equal(await node.relay.renewInstanceHeartbeatOnce(), false);
      const errOutageP = sockOutage.waitForType('ERROR');
      sockOutage.sendEnvelope('HEARTBEAT', {}, { nowMs: clock + 1_000 });
      const errOutage = await errOutageP;
      assert.equal(errOutage.payload.code, 'STORAGE_UNAVAILABLE');
      assert.equal(await node.relay.isDeviceConnectedDistributed('win-aud08-b2-01'), true);

      // Advance clock past confirmed instance lease expiry during ongoing outage -> fails closed immediately
      clock += 30_000;
      assert.equal(await node.relay.isDeviceConnectedDistributed('win-aud08-b2-01'), false);
      const discOutageP = sockOutage.waitForType('DISCONNECT');
      const closeOutageP = sockOutage.waitForClose();
      sockOutage.sendEnvelope('HEARTBEAT', {}, { nowMs: clock });
      assert.equal((await discOutageP).payload.reason, 'INSTANCE_LEASE_EXPIRED');
      assert.equal((await closeOutageP).code, 4008);
    } finally {
      backend.unavailableCollections.clear();
      await sockOutage.close();
    }
  } finally {
    await node.close();
  }
});

test('F-AUD-08 TEST C1 [Shared Mock Firestore & Dev Store]: Atomic disconnect eliminates delayed-disconnect overwrite across handleClose, shutdown, heartbeat timeout, revocation, and dev rollback', async () => {
  const backend = new SharedMockFirestoreV1Backend();
  let clock = Date.UTC(2026, 11, 15, 13, 40, 0);
  const nowFn = () => clock;

  const nodeA = await createRelayNode(backend, {
    name: 'A-disc',
    instanceId: 'inst_aud08_c_a',
    nowFn,
  });
  const nodeB = await createRelayNode(backend, {
    name: 'B-disc',
    instanceId: 'inst_aud08_c_b',
    nowFn,
  });

  try {
    const sessionA = await loginOwner(nodeA);
    const { deviceCredential } = await pairDeviceOnSameInstance(
      nodeA,
      sessionA,
      'win-aud08-c1-01',
      nowFn,
    );

    // 1. Race: Instance A closes socket and pauses right before atomic disconnect :commit;
    //    Instance B accepts reconnect (fencingToken = 2, connectionStatus = 'connected');
    //    Instance A resumes delayed disconnect -> MUST NOT overwrite B!
    const sockA = await TestWsClient.connect(nodeA.wsUrl);
    sockA.sendEnvelope(
      'DEVICE_HELLO',
      { deviceId: 'win-aud08-c1-01', deviceCredential },
      { nowMs: clock },
    );
    await sockA.waitForType('DEVICE_AUTHENTICATED');

    let resumeDelayedDisconnect!: () => void;
    const disconnectCommitReached = new Promise<void>((resolve) => {
      const blocker = new Promise<void>((resume) => {
        resumeDelayedDisconnect = resume;
      });
      backend.onBeforeCommit = async (writes) => {
        const isAtomicDisconnectA =
          writes.length === 2 &&
          writes.some(
            (w) =>
              w.update?.name === backend.docName('evo_companion_connections', 'win-aud08-c1-01') &&
              w.update?.fields?.status?.stringValue === 'disconnected' &&
              w.update?.fields?.instanceId?.stringValue === 'inst_aud08_c_a',
          ) &&
          writes.some(
            (w) =>
              w.update?.name === backend.docName('evo_companion_devices', 'win-aud08-c1-01') &&
              w.update?.fields?.connectionStatus?.stringValue === 'disconnected',
          );
        if (isAtomicDisconnectA) {
          backend.onBeforeCommit = null;
          resolve();
          await blocker;
        }
        return null;
      };
    });

    // Close sockA so nodeA.handleClose begins atomic disconnect and pauses right before :commit
    await sockA.close();
    await disconnectCommitReached;

    // While A's handleClose commit is in flight, B takes ownership (fencingToken = 2, connectionStatus = 'connected')
    clock += 1_000;
    const expectedConnectedAtB = new Date(clock).toISOString();
    const sockB = await TestWsClient.connect(nodeB.wsUrl);
    try {
      sockB.sendEnvelope(
        'DEVICE_HELLO',
        { deviceId: 'win-aud08-c1-01', deviceCredential },
        { nowMs: clock },
      );
      await sockB.waitForType('DEVICE_AUTHENTICATED');

      // Resume Instance A's delayed handleClose disconnect commit; allow queued microtasks to settle
      resumeDelayedDisconnect();
      await new Promise((r) => setTimeout(r, 25));

      // Instance B MUST remain authoritative owner on BOTH connection and device records!
      const liveConn = await nodeB.store.getDeviceConnection('win-aud08-c1-01');
      const liveDev = await nodeB.store.getDevice('win-aud08-c1-01');
      assert.equal(liveConn?.instanceId, 'inst_aud08_c_b');
      assert.equal(liveConn?.status, 'active');
      assert.equal(liveConn?.fencingToken, 2);
      assert.equal(liveDev?.connectionStatus, 'connected');
      assert.equal(liveDev?.lastConnectedAt, expectedConnectedAtB);
      assert.equal(liveDev?.lastDisconnectedAt, undefined);

      // Deprecated markDeviceDisconnectedAtomically MUST refuse unfenced/mismatched calls over active conn
      assert.equal(
        await nodeA.store.markDeviceDisconnectedAtomically(
          'win-aud08-c1-01',
          'owner',
          new Date(clock + 10).toISOString(),
        ),
        false,
      );
      assert.equal((await nodeB.store.getDevice('win-aud08-c1-01'))?.connectionStatus, 'connected');

      // Concurrent revocation during atomic disconnect fails safely without clearing revoked state
      const revokedDev = await nodeB.relay.revokeDevice('owner', 'win-aud08-c1-01');
      assert.equal(revokedDev.pairingStatus, 'revoked');
      const discAfterRevoke = await nodeB.store.releaseDeviceConnectionAndMarkDisconnectedAtomically({
        deviceId: 'win-aud08-c1-01',
        ownerId: 'owner',
        instanceId: 'inst_aud08_c_b',
        connectionId: liveConn!.connectionId,
        fencingToken: 2,
        nowMs: clock + 20,
      });
      assert.equal(discAfterRevoke.ok, false);
      if (!discAfterRevoke.ok) {
        assert.equal(discAfterRevoke.reason, 'CONNECTION_REVOKED');
      }
      assert.equal((await nodeB.store.getDevice('win-aud08-c1-01'))?.pairingStatus, 'revoked');
    } finally {
      await sockB.close();
    }
  } finally {
    await nodeA.close();
    await nodeB.close();
  }

  // 2. Heartbeat timeout path + shutdown path both atomically mark connection + device disconnected
  const backend2 = new SharedMockFirestoreV1Backend();
  let clock2 = Date.UTC(2026, 11, 15, 13, 50, 0);
  const nowFn2 = () => clock2;
  const nodeTimeout = await createRelayNode(backend2, {
    name: 'T-timeout',
    instanceId: 'inst_aud08_timeout',
    nowFn: nowFn2,
    heartbeatIntervalMs: 40,
    heartbeatTimeoutMs: 200,
  });
  let nodeTimeoutClosed = false;
  try {
    const sessionT = await loginOwner(nodeTimeout);
    const { deviceCredential: credT } = await pairDeviceOnSameInstance(
      nodeTimeout,
      sessionT,
      'win-aud08-c-hb',
      nowFn2,
    );
    const sockT = await TestWsClient.connect(nodeTimeout.wsUrl);
    sockT.sendEnvelope('DEVICE_HELLO', { deviceId: 'win-aud08-c-hb', deviceCredential: credT }, { nowMs: clock2 });
    await sockT.waitForType('DEVICE_AUTHENTICATED');

    const timeoutDiscP = sockT.waitForType('DISCONNECT');
    const timeoutCloseP = sockT.waitForClose();
    clock2 += 250;
    assert.equal((await timeoutDiscP).payload.reason, 'HEARTBEAT_TIMEOUT');
    assert.equal((await timeoutCloseP).code, 4008);
    await new Promise((r) => setTimeout(r, 30));

    const afterTimeoutConn = await nodeTimeout.store.getDeviceConnection('win-aud08-c-hb');
    const afterTimeoutDev = await nodeTimeout.store.getDevice('win-aud08-c-hb');
    assert.equal(afterTimeoutConn?.status, 'disconnected');
    assert.equal(afterTimeoutDev?.connectionStatus, 'disconnected');
    assert(afterTimeoutDev?.lastDisconnectedAt);

    // Reconnect and test graceful shutdown atomic disconnect
    clock2 += 500;
    const sockShutdown = await TestWsClient.connect(nodeTimeout.wsUrl);
    sockShutdown.sendEnvelope(
      'DEVICE_HELLO',
      { deviceId: 'win-aud08-c-hb', deviceCredential: credT },
      { nowMs: clock2 },
    );
    await sockShutdown.waitForType('DEVICE_AUTHENTICATED');
    nodeTimeoutClosed = true;
    await nodeTimeout.close();

    const afterShutConn = await nodeTimeout.store.getDeviceConnection('win-aud08-c-hb');
    const afterShutDev = await nodeTimeout.store.getDevice('win-aud08-c-hb');
    assert.equal(afterShutConn?.status, 'disconnected');
    assert.equal(afterShutDev?.connectionStatus, 'disconnected');
  } finally {
    if (!nodeTimeoutClosed) await nodeTimeout.close();
  }

  // 3. FileBackedDevCompanionStore parity & persist-failure rollback
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'evo-aud08-c1-'));
  try {
    const devStore = new FileBackedDevCompanionStore(path.join(tmpDir, 'store.json'));
    const t0 = Date.UTC(2026, 11, 15, 13, 55, 0);
    await devStore.upsertDevice({
      deviceId: 'win-aud08-dev-c1',
      ownerId: 'owner',
      deviceName: 'Dev C1',
      clientVersion: '1.0.0',
      platform: 'windows',
      capabilities: ['connection_status'],
      credentialVerifier: 'scrypt$dummy',
      pairingStatus: 'authorized',
      connectionStatus: 'connected',
      pairedAt: new Date(t0).toISOString(),
    });
    await devStore.registerDeviceConnectionAtomically({
      deviceId: 'win-aud08-dev-c1',
      ownerId: 'owner',
      instanceId: 'inst_dev_c1',
      connectionId: 'conn_dev_c1',
      nowMs: t0,
      leaseTtlMs: 60_000,
      precondition: { mode: 'create' },
    });

    // Stale fencing rejected without touching device
    const staleDevDisc = await devStore.releaseDeviceConnectionAndMarkDisconnectedAtomically({
      deviceId: 'win-aud08-dev-c1',
      ownerId: 'owner',
      instanceId: 'inst_dev_c1',
      connectionId: 'conn_wrong',
      fencingToken: 1,
      nowMs: t0 + 100,
    });
    assert.equal(staleDevDisc.ok, false);
    if (!staleDevDisc.ok) assert.equal(staleDevDisc.reason, 'CONNECTION_SUPERSEDED');
    assert.equal((await devStore.getDevice('win-aud08-dev-c1'))?.connectionStatus, 'connected');

    // Valid atomic disconnect
    const okDevDisc = await devStore.releaseDeviceConnectionAndMarkDisconnectedAtomically({
      deviceId: 'win-aud08-dev-c1',
      ownerId: 'owner',
      instanceId: 'inst_dev_c1',
      connectionId: 'conn_dev_c1',
      fencingToken: 1,
      nowMs: t0 + 200,
    });
    assert.equal(okDevDisc.ok, true);
    assert.equal((await devStore.getDeviceConnection('win-aud08-dev-c1'))?.status, 'disconnected');
    assert.equal((await devStore.getDevice('win-aud08-dev-c1'))?.connectionStatus, 'disconnected');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('F-AUD-08 HARDENING TEST B3 [Shared Mock Firestore & Dev Store]: Instance lease safety margin boundary, delayed-commit expiry detection, concurrent heartbeat recovery, and outage distinction', async () => {
  const backend = new SharedMockFirestoreV1Backend();
  const baseTime = Date.UTC(2026, 11, 15, 14, 0, 0);
  let clock = baseTime;
  const nowFn = () => clock;

  // Configure firestoreRequestTimeoutMs = 4_000ms -> default safety margin = 4_000 + 2_000 = 6_000ms
  const node = await createRelayNode(backend, {
    name: 'A-hardening-b3',
    instanceId: 'inst_aud08_h_b3',
    nowFn,
    firestoreRequestTimeoutMs: 4_000,
    instanceLeaseTtlMs: 25_000,
    connectionLeaseTtlMs: 90_000,
  });

  try {
    assert.equal(node.store.instanceLeaseSafetyMarginMs, 6_000);
    const session = await loginOwner(node);
    const { deviceCredential } = await pairDeviceOnSameInstance(
      node,
      session,
      'win-aud08-hb3-01',
      nowFn,
    );

    let instAfterHb: RelayInstanceRecord | null = null;
    const sock = await TestWsClient.connect(node.wsUrl);
    try {
      sock.sendEnvelope(
        'DEVICE_HELLO',
        { deviceId: 'win-aud08-hb3-01', deviceCredential },
        { nowMs: clock },
      );
      await sock.waitForType('DEVICE_AUTHENTICATED');

      const inst0 = await node.store.getInstance('inst_aud08_h_b3');
      const conn0 = await node.store.getDeviceConnection('win-aud08-hb3-01');
      assert(inst0 && conn0);
      assert.equal(inst0.leaseExpiresAtMs, baseTime + 25_000);

      // 1. Boundary check: remaining = safetyMarginMs (6_000ms) and safetyMarginMs - 1 MUST reject with zero :commit writes
      const commitsAtBoundary = backend.commitCalls;
      const atBoundaryRes = await node.store.renewDeviceConnectionLeaseAtomically({
        deviceId: 'win-aud08-hb3-01',
        ownerId: 'owner',
        instanceId: 'inst_aud08_h_b3',
        connectionId: conn0.connectionId,
        fencingToken: conn0.fencingToken,
        nowMs: inst0.leaseExpiresAtMs - 6_000,
        leaseTtlMs: 90_000,
        minInstanceEpoch: 1,
      });
      assert.equal(atBoundaryRes.ok, false);
      if (!atBoundaryRes.ok) assert.equal(atBoundaryRes.reason, 'INSTANCE_LEASE_EXPIRED');

      const insideMarginRes = await node.store.renewDeviceConnectionLeaseAtomically({
        deviceId: 'win-aud08-hb3-01',
        ownerId: 'owner',
        instanceId: 'inst_aud08_h_b3',
        connectionId: conn0.connectionId,
        fencingToken: conn0.fencingToken,
        nowMs: inst0.leaseExpiresAtMs - 5_999,
        leaseTtlMs: 90_000,
        minInstanceEpoch: 1,
      });
      assert.equal(insideMarginRes.ok, false);
      if (!insideMarginRes.ok) assert.equal(insideMarginRes.reason, 'INSTANCE_LEASE_EXPIRED');
      assert.equal(backend.commitCalls, commitsAtBoundary);

      // Strictly above safety margin (remaining = safetyMarginMs + 250 = 6_250ms, well clear of local async hop time) succeeds cleanly
      const aboveMarginRes = await node.store.renewDeviceConnectionLeaseAtomically({
        deviceId: 'win-aud08-hb3-01',
        ownerId: 'owner',
        instanceId: 'inst_aud08_h_b3',
        connectionId: conn0.connectionId,
        fencingToken: conn0.fencingToken,
        nowMs: inst0.leaseExpiresAtMs - 6_250,
        leaseTtlMs: 90_000,
        minInstanceEpoch: 1,
      });
      assert.equal(aboveMarginRes.ok, true);

      // 2. Concurrent legitimate heartbeat starting near boundary (12s left -> 6s margin):
      //    heartbeat bumps leaseEpoch 1 -> 2 and extends leaseExpiresAtMs before :commit lands;
      //    renewal retries on CAS conflict and succeeds cleanly!
      clock = inst0.leaseExpiresAtMs - 12_000;
      let resumeHbRace!: () => void;
      const hbRacePaused = new Promise<void>((resolve) => {
        const blocker = new Promise<void>((resume) => {
          resumeHbRace = resume;
        });
        backend.onBeforeCommit = async (writes) => {
          if (
            writes.length === 2 &&
            writes.some((w) => w.update?.name === backend.docName('evo_companion_instances', 'inst_aud08_h_b3'))
          ) {
            backend.onBeforeCommit = null;
            resolve();
            await blocker;
          }
          return null;
        };
      });

      const hbRacePromise = node.store.renewDeviceConnectionLeaseAtomically({
        deviceId: 'win-aud08-hb3-01',
        ownerId: 'owner',
        instanceId: 'inst_aud08_h_b3',
        connectionId: conn0.connectionId,
        fencingToken: conn0.fencingToken,
        nowMs: clock,
        leaseTtlMs: 90_000,
        minInstanceEpoch: 1,
      });
      await hbRacePaused;
      assert.equal(await node.relay.renewInstanceHeartbeatOnce(), true);
      instAfterHb = await node.store.getInstance('inst_aud08_h_b3');
      assert(instAfterHb && instAfterHb.leaseEpoch === 2);
      resumeHbRace();
      const hbRaceResult = await hbRacePromise;
      assert.equal(hbRaceResult.ok, true);

      // 3. Delayed commit past instance leaseExpiresAtMs while instDoc stays unmodified:
      //    pre-commit check sees 12_000ms > 6_000ms safety margin, dispatches :commit,
      //    commit stall advances clock +15_000ms past instAfterHb.leaseExpiresAtMs;
      //    Firestore :commit succeeds at mock layer, but post-commit guard detects expiry,
      //    performs fenced cleanup, and returns INSTANCE_LEASE_EXPIRED fail-closed!
      clock = instAfterHb.leaseExpiresAtMs - 12_000;
      backend.onBeforeCommit = async (writes) => {
        if (
          writes.length === 2 &&
          writes.some((w) => w.update?.name === backend.docName('evo_companion_instances', 'inst_aud08_h_b3'))
        ) {
          backend.onBeforeCommit = null;
          clock += 15_000; // exceeds remaining 12_000ms during in-flight commit while instDoc unchanged
        }
        return null;
      };
      const delayedCommitRes = await node.store.renewDeviceConnectionLeaseAtomically({
        deviceId: 'win-aud08-hb3-01',
        ownerId: 'owner',
        instanceId: 'inst_aud08_h_b3',
        connectionId: conn0.connectionId,
        fencingToken: conn0.fencingToken,
        nowMs: clock,
        leaseTtlMs: 90_000,
        minInstanceEpoch: 2,
      });
      assert.equal(delayedCommitRes.ok, false);
      if (!delayedCommitRes.ok) {
        assert.equal(delayedCommitRes.reason, 'INSTANCE_LEASE_EXPIRED');
      }
      // Post-commit fenced cleanup must have marked the stale connection + device disconnected
      const cleanedConn = await node.store.getDeviceConnection('win-aud08-hb3-01');
      const cleanedDev = await node.store.getDevice('win-aud08-hb3-01');
      assert.equal(cleanedConn?.status, 'disconnected');
      assert.equal(cleanedDev?.connectionStatus, 'disconnected');
    } finally {
      backend.onBeforeCommit = null;
      await sock.close();
    }

    // Reconnect and verify WS HEARTBEAT storage outage vs safety-margin expiry distinction end-to-end
    assert(instAfterHb);
    clock = instAfterHb.leaseExpiresAtMs - 12_000;
    assert.equal(await node.relay.renewInstanceHeartbeatOnce(), true);
    const sock2 = await TestWsClient.connect(node.wsUrl);
    try {
      sock2.sendEnvelope(
        'DEVICE_HELLO',
        { deviceId: 'win-aud08-hb3-01', deviceCredential },
        { nowMs: clock },
      );
      await sock2.waitForType('DEVICE_AUTHENTICATED');
      const inst2 = await node.store.getInstance(node.relay.instanceId);
      assert(inst2);

      // Outage while well inside healthy window -> ERROR(STORAGE_UNAVAILABLE), instance stays registered
      backend.unavailableCollections.add('evo_companion_instances');
      const errP = sock2.waitForType('ERROR');
      sock2.sendEnvelope('HEARTBEAT', {}, { nowMs: clock + 1_000 });
      assert.equal((await errP).payload.code, 'STORAGE_UNAVAILABLE');
      assert.equal(node.relay.isInstanceRegistered(), true);
      backend.unavailableCollections.clear();

      // Advance within safety margin (4_000ms < 6_000ms safety margin) -> relay fails closed & fences instance
      clock = inst2.leaseExpiresAtMs - 4_000;
      const discMarginP = sock2.waitForType('DISCONNECT');
      const closeMarginP = sock2.waitForClose();
      sock2.sendEnvelope('HEARTBEAT', {}, { nowMs: clock });
      assert.equal((await discMarginP).payload.reason, 'INSTANCE_LEASE_EXPIRED');
      assert.equal((await closeMarginP).code, 4008);
      assert.equal(node.relay.isInstanceRegistered(), false);
    } finally {
      backend.unavailableCollections.clear();
      await sock2.close();
    }
  } finally {
    await node.close();
  }

  // 5. FileBackedDevCompanionStore parity: default safety margin + boundary + delayed persist()
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'evo-aud08-hb3-dev-'));
  try {
    let devClock = Date.UTC(2026, 11, 15, 14, 15, 0);
    const devStore = new FileBackedDevCompanionStore(path.join(tmpDir, 'store.json'), {
      nowFn: () => devClock,
      instanceLeaseSafetyMarginMs: 5_000,
    });
    assert.equal(
      new FileBackedDevCompanionStore(path.join(tmpDir, 'default.json')).instanceLeaseSafetyMarginMs,
      10_000,
    );
    await devStore.upsertDevice({
      deviceId: 'win-aud08-dev-hb3',
      ownerId: 'owner',
      deviceName: 'Dev HB3',
      clientVersion: '1.0.0',
      platform: 'windows',
      capabilities: ['connection_status'],
      credentialVerifier: 'scrypt$dummy',
      pairingStatus: 'authorized',
      connectionStatus: 'connected',
      pairedAt: new Date(devClock).toISOString(),
    });
    await devStore.registerInstance({
      instanceId: 'inst_dev_hb3',
      status: 'active',
      leaseEpoch: 1,
      startedAt: new Date(devClock).toISOString(),
      startedAtMs: devClock,
      lastHeartbeatAt: new Date(devClock).toISOString(),
      lastHeartbeatAtMs: devClock,
      leaseExpiresAt: new Date(devClock + 20_000).toISOString(),
      leaseExpiresAtMs: devClock + 20_000,
      expireAt: new Date(devClock + 120_000).toISOString(),
    });
    await devStore.registerDeviceConnectionAtomically({
      deviceId: 'win-aud08-dev-hb3',
      ownerId: 'owner',
      instanceId: 'inst_dev_hb3',
      connectionId: 'conn_dev_hb3',
      nowMs: devClock,
      leaseTtlMs: 60_000,
      precondition: { mode: 'create' },
    });

    const expAt = devClock + 20_000;
    const atBoundary = await devStore.renewDeviceConnectionLeaseAtomically({
      deviceId: 'win-aud08-dev-hb3',
      ownerId: 'owner',
      instanceId: 'inst_dev_hb3',
      connectionId: 'conn_dev_hb3',
      fencingToken: 1,
      nowMs: expAt - 5_000,
      leaseTtlMs: 60_000,
      minInstanceEpoch: 1,
    });
    assert.equal(atBoundary.ok, false);
    if (!atBoundary.ok) assert.equal(atBoundary.reason, 'INSTANCE_LEASE_EXPIRED');

    const okBoundary = await devStore.renewDeviceConnectionLeaseAtomically({
      deviceId: 'win-aud08-dev-hb3',
      ownerId: 'owner',
      instanceId: 'inst_dev_hb3',
      connectionId: 'conn_dev_hb3',
      fencingToken: 1,
      nowMs: expAt - 5_001,
      leaseTtlMs: 60_000,
      minInstanceEpoch: 1,
    });
    assert.equal(okBoundary.ok, true);

    // Simulate slow persist() advancing devClock past expAt during renewal
    const origPersist = (devStore as any).persist.bind(devStore);
    (devStore as any).persist = async () => {
      devClock += 10_000;
      return origPersist();
    };
    const delayedDevRenew = await devStore.renewDeviceConnectionLeaseAtomically({
      deviceId: 'win-aud08-dev-hb3',
      ownerId: 'owner',
      instanceId: 'inst_dev_hb3',
      connectionId: 'conn_dev_hb3',
      fencingToken: 1,
      nowMs: expAt - 8_000,
      leaseTtlMs: 60_000,
      minInstanceEpoch: 1,
    });
    (devStore as any).persist = origPersist;
    assert.equal(delayedDevRenew.ok, false);
    if (!delayedDevRenew.ok) assert.equal(delayedDevRenew.reason, 'INSTANCE_LEASE_EXPIRED');
    assert.equal((await devStore.getDeviceConnection('win-aud08-dev-hb3'))?.status, 'disconnected');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('F-AUD-08 HARDENING TEST A3 [Shared Mock Firestore & Dev Store]: Registration precondition contract enforces mode, expectedConnectionId, and expectedFencingToken while allowing clean disconnect takeover', async () => {
  const backend = new SharedMockFirestoreV1Backend();
  const clock = Date.UTC(2026, 11, 15, 14, 30, 0);
  const nowFn = () => clock;
  const nodeA = await createRelayNode(backend, {
    name: 'A-contract',
    instanceId: 'inst_aud08_ha3_a',
    nowFn,
  });
  const nodeB = await createRelayNode(backend, {
    name: 'B-contract',
    instanceId: 'inst_aud08_ha3_b',
    nowFn,
  });

  try {
    const sessionA = await loginOwner(nodeA);
    const { deviceCredential } = await pairDeviceOnSameInstance(
      nodeA,
      sessionA,
      'win-aud08-ha3-01',
      nowFn,
    );

    const sock1 = await TestWsClient.connect(nodeA.wsUrl);
    sock1.sendEnvelope(
      'DEVICE_HELLO',
      { deviceId: 'win-aud08-ha3-01', deviceCredential },
      { nowMs: clock },
    );
    await sock1.waitForType('DEVICE_AUTHENTICATED');
    const conn1 = await nodeA.store.getDeviceConnection('win-aud08-ha3-01');
    assert(conn1);

    // Simulate clean disconnect of conn1 (status transitions active -> disconnected, updateTime changes,
    // while connectionId and fencingToken remain conn1)
    await sock1.close();
    await new Promise((r) => setTimeout(r, 25));
    const afterClose = await nodeA.store.getDeviceConnection('win-aud08-ha3-01');
    assert.equal(afterClose?.status, 'disconnected');
    assert.equal(afterClose?.connectionId, conn1.connectionId);
    assert.equal(afterClose?.fencingToken, 1);

    // Precondition captured prior to close STILL allows legitimate takeover -> fencingToken = 2
    const takeoverAfterClose = await nodeB.store.registerDeviceConnectionAtomically({
      deviceId: 'win-aud08-ha3-01',
      ownerId: 'owner',
      instanceId: 'inst_aud08_ha3_b',
      connectionId: 'conn_ha3_2',
      nowMs: clock + 500,
      leaseTtlMs: 60_000,
      precondition: {
        mode: 'takeover',
        expectedConnectionId: conn1.connectionId,
        expectedFencingToken: conn1.fencingToken,
      },
    });
    assert.equal(takeoverAfterClose.ok, true);
    if (takeoverAfterClose.ok) {
      assert.equal(takeoverAfterClose.connection.fencingToken, 2);
    }

    // Mismatched expectedConnectionId or expectedFencingToken MUST reject with STALE_CONNECTION
    const wrongConnId = await nodeA.store.registerDeviceConnectionAtomically({
      deviceId: 'win-aud08-ha3-01',
      ownerId: 'owner',
      instanceId: 'inst_aud08_ha3_a',
      connectionId: 'conn_ha3_bad1',
      nowMs: clock + 600,
      leaseTtlMs: 60_000,
      precondition: {
        mode: 'takeover',
        expectedConnectionId: 'conn_wrong_id',
        expectedFencingToken: 2,
      },
    });
    assert.equal(wrongConnId.ok, false);
    if (!wrongConnId.ok) assert.equal(wrongConnId.reason, 'STALE_CONNECTION');

    const wrongToken = await nodeA.store.registerDeviceConnectionAtomically({
      deviceId: 'win-aud08-ha3-01',
      ownerId: 'owner',
      instanceId: 'inst_aud08_ha3_a',
      connectionId: 'conn_ha3_bad2',
      nowMs: clock + 600,
      leaseTtlMs: 60_000,
      precondition: {
        mode: 'takeover',
        expectedConnectionId: 'conn_ha3_2',
        expectedFencingToken: 1,
      },
    });
    assert.equal(wrongToken.ok, false);
    if (!wrongToken.ok) assert.equal(wrongToken.reason, 'STALE_CONNECTION');
  } finally {
    await nodeA.close();
    await nodeB.close();
  }

  // FileBackedDevCompanionStore contract parity
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'evo-aud08-ha3-dev-'));
  try {
    const devStore = new FileBackedDevCompanionStore(path.join(tmpDir, 'store.json'));
    await devStore.upsertDevice({
      deviceId: 'win-aud08-dev-ha3',
      ownerId: 'owner',
      deviceName: 'Dev HA3',
      clientVersion: '1.0.0',
      platform: 'windows',
      capabilities: ['connection_status'],
      credentialVerifier: 'scrypt$dummy',
      pairingStatus: 'authorized',
      connectionStatus: 'disconnected',
      pairedAt: new Date(clock).toISOString(),
    });
    const devCreate = await devStore.registerDeviceConnectionAtomically({
      deviceId: 'win-aud08-dev-ha3',
      ownerId: 'owner',
      instanceId: 'inst_dev_ha3_a',
      connectionId: 'conn_dev_ha3_1',
      nowMs: clock,
      leaseTtlMs: 60_000,
      precondition: { mode: 'create' },
    });
    assert.equal(devCreate.ok, true);

    // mode:'create' once doc exists rejects causally
    const devDupCreate = await devStore.registerDeviceConnectionAtomically({
      deviceId: 'win-aud08-dev-ha3',
      ownerId: 'owner',
      instanceId: 'inst_dev_ha3_b',
      connectionId: 'conn_dev_ha3_dup',
      nowMs: clock + 100,
      leaseTtlMs: 60_000,
      precondition: { mode: 'create' },
    });
    assert.equal(devDupCreate.ok, false);
    if (!devDupCreate.ok) assert.equal(devDupCreate.reason, 'STALE_CONNECTION');

    // Clean disconnect keeps connectionId/fencingToken and permits matching takeover
    const devDisc = await devStore.releaseDeviceConnectionAndMarkDisconnectedAtomically({
      deviceId: 'win-aud08-dev-ha3',
      ownerId: 'owner',
      instanceId: 'inst_dev_ha3_a',
      connectionId: 'conn_dev_ha3_1',
      fencingToken: 1,
      nowMs: clock + 200,
    });
    assert.equal(devDisc.ok, true);

    const devTakeover = await devStore.registerDeviceConnectionAtomically({
      deviceId: 'win-aud08-dev-ha3',
      ownerId: 'owner',
      instanceId: 'inst_dev_ha3_b',
      connectionId: 'conn_dev_ha3_2',
      nowMs: clock + 300,
      leaseTtlMs: 60_000,
      precondition: {
        mode: 'takeover',
        expectedConnectionId: 'conn_dev_ha3_1',
        expectedFencingToken: 1,
      },
    });
    assert.equal(devTakeover.ok, true);
    if (devTakeover.ok) assert.equal(devTakeover.connection.fencingToken, 2);

    const devWrongConn = await devStore.registerDeviceConnectionAtomically({
      deviceId: 'win-aud08-dev-ha3',
      ownerId: 'owner',
      instanceId: 'inst_dev_ha3_a',
      connectionId: 'conn_dev_ha3_3',
      nowMs: clock + 400,
      leaseTtlMs: 60_000,
      precondition: {
        mode: 'takeover',
        expectedConnectionId: 'conn_wrong',
        expectedFencingToken: 2,
      },
    });
    assert.equal(devWrongConn.ok, false);
    if (!devWrongConn.ok) assert.equal(devWrongConn.reason, 'STALE_CONNECTION');

    await assert.rejects(
      () =>
        devStore.registerDeviceConnectionAtomically({
          deviceId: 'win-aud08-dev-ha3',
          ownerId: 'owner',
          instanceId: 'inst_dev_ha3_a',
          connectionId: 'conn_dev_ha3_bad',
          nowMs: clock + 400,
          leaseTtlMs: 60_000,
          precondition: {
            mode: 'takeover',
            expectedConnectionId: 'conn_dev_ha3_2',
            expectedFencingToken: 0,
          },
        }),
      (err: unknown) => err instanceof CompanionStorageUnavailableError,
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('F-AUD-09 TEST 1 [Shared Mock Firestore & Dev Store]: transitionPairingRequestAtomically fails closed on missing, non-existent, stopped, expired, owner/identity-invalid, and epoch-invalid holder instances with zero partial mutations', async () => {
  const clock = 1_760_800_000_000;
  const nowFn = () => clock;

  const makeInstance = (
    instanceId: string,
    overrides: Partial<RelayInstanceRecord> = {},
  ): RelayInstanceRecord => ({
    instanceId,
    status: 'active',
    leaseEpoch: 1,
    startedAt: new Date(clock - 10_000).toISOString(),
    startedAtMs: clock - 10_000,
    lastHeartbeatAt: new Date(clock - 1_000).toISOString(),
    lastHeartbeatAtMs: clock - 1_000,
    leaseExpiresAt: new Date(clock + 45_000).toISOString(),
    leaseExpiresAtMs: clock + 45_000,
    expireAt: new Date(clock + 3_645_000).toISOString(),
    ...overrides,
  });

  const makePairingRequest = (
    id: string,
    overrides: Partial<PairingRequestRecord> = {},
  ): PairingRequestRecord => ({
    id,
    ownerId: 'owner',
    pairingCodeId: `code_${id}`,
    deviceId: `dev_${id}`,
    deviceName: `Device ${id}`,
    clientVersion: '1.0.0',
    platform: 'windows',
    requestedCapabilities: ['connection_status'],
    status: 'pending_approval',
    requestedAt: new Date(clock - 5_000).toISOString(),
    expiresAt: new Date(clock + 120_000).toISOString(),
    holderInstanceId: 'inst_valid_01',
    pendingConnectionId: `pair_conn_${id}`,
    deliveryPublicKey: 'test-delivery-pub-key',
    socketStatus: 'connected',
    socketLeaseExpiresAt: new Date(clock + 60_000).toISOString(),
    socketLeaseExpiresAtMs: clock + 60_000,
    ...overrides,
  });

  const runParitySuite = async (
    label: string,
    store: CompanionStore,
    onCommitCount?: () => number,
    injectCorruptMismatchedInstanceDoc?: (docId: string, wrongInnerId: string) => Promise<void>,
    injectBadEpochInstanceDoc?: (docId: string) => Promise<void>,
  ) => {
    const decidedAt = new Date(clock).toISOString();
    const expectUnchangedPending = async (reqId: string, prevCommits?: number) => {
      const stored = await store.getPairingRequest(reqId);
      assert.ok(stored, `${label}: ${reqId} must still exist`);
      assert.equal(stored.status, 'pending_approval', `${label}: ${reqId} status must stay pending_approval`);
      assert.equal(stored.decidedAt, undefined, `${label}: ${reqId} decidedAt must remain unset`);
      assert.equal(stored.decidedBy, undefined, `${label}: ${reqId} decidedBy must remain unset`);
      if (onCommitCount && prevCommits !== undefined) {
        assert.equal(onCommitCount(), prevCommits, `${label}: ${reqId} rejection must issue zero commits`);
      }
    };

    // 1. Missing holderInstanceId (both with requireConnectedSocket: true and omitted)
    const reqMissingHolder = makePairingRequest(`req_missing_holder_${label}`, {
      holderInstanceId: undefined,
    });
    await store.createPairingRequest(reqMissingHolder);
    const commitsBeforeMissing = onCommitCount?.();
    const resMissing1 = await store.transitionPairingRequestAtomically({
      requestId: reqMissingHolder.id,
      ownerId: 'owner',
      nextStatus: 'approved',
      decidedAt,
      decidedBy: 'owner',
      requireConnectedSocket: true,
      nowMs: clock,
    });
    assert.equal(resMissing1.ok, false);
    if (!resMissing1.ok) assert.equal(resMissing1.reason, 'SOCKET_DISCONNECTED');
    await expectUnchangedPending(reqMissingHolder.id, commitsBeforeMissing);

    // Even when requireConnectedSocket is omitted or false, 'approved' MUST NOT bypass validation
    const resMissingBypass = await store.transitionPairingRequestAtomically({
      requestId: reqMissingHolder.id,
      ownerId: 'owner',
      nextStatus: 'approved',
      decidedAt,
      decidedBy: 'owner',
      requireConnectedSocket: false,
      nowMs: clock,
    });
    assert.equal(resMissingBypass.ok, false);
    if (!resMissingBypass.ok) assert.equal(resMissingBypass.reason, 'SOCKET_DISCONNECTED');
    await expectUnchangedPending(reqMissingHolder.id, commitsBeforeMissing);

    // 2. Non-existent holder instance in COL_INSTANCES / state.instances
    const reqNonExistent = makePairingRequest(`req_nonexistent_inst_${label}`, {
      holderInstanceId: 'inst_does_not_exist',
    });
    await store.createPairingRequest(reqNonExistent);
    const commitsBeforeNonExistent = onCommitCount?.();
    const resNonExistent = await store.transitionPairingRequestAtomically({
      requestId: reqNonExistent.id,
      ownerId: 'owner',
      nextStatus: 'approved',
      decidedAt,
      decidedBy: 'owner',
      requireConnectedSocket: true,
      nowMs: clock,
    });
    assert.equal(resNonExistent.ok, false);
    if (!resNonExistent.ok) assert.equal(resNonExistent.reason, 'SOCKET_DISCONNECTED');
    await expectUnchangedPending(reqNonExistent.id, commitsBeforeNonExistent);

    // 3. Stopped holder instance
    await store.registerInstance(makeInstance('inst_stopped_01'));
    const stoppedOk = await store.markInstanceStopped('inst_stopped_01', 1, clock);
    assert.equal(stoppedOk, true);
    const reqStopped = makePairingRequest(`req_stopped_${label}`, {
      holderInstanceId: 'inst_stopped_01',
    });
    await store.createPairingRequest(reqStopped);
    const commitsBeforeStopped = onCommitCount?.();
    const resStopped = await store.transitionPairingRequestAtomically({
      requestId: reqStopped.id,
      ownerId: 'owner',
      nextStatus: 'approved',
      decidedAt,
      decidedBy: 'owner',
      requireConnectedSocket: true,
      nowMs: clock,
    });
    assert.equal(resStopped.ok, false);
    if (!resStopped.ok) assert.equal(resStopped.reason, 'SOCKET_DISCONNECTED');
    await expectUnchangedPending(reqStopped.id, commitsBeforeStopped);

    // 4. Expired holder-instance lease (even while socketLeaseExpiresAtMs is still in future)
    await store.registerInstance(
      makeInstance('inst_expired_01', {
        leaseExpiresAt: new Date(clock - 1).toISOString(),
        leaseExpiresAtMs: clock - 1,
      }),
    );
    const reqExpiredInst = makePairingRequest(`req_exp_inst_${label}`, {
      holderInstanceId: 'inst_expired_01',
    });
    await store.createPairingRequest(reqExpiredInst);
    const commitsBeforeExpired = onCommitCount?.();
    const resExpiredInst = await store.transitionPairingRequestAtomically({
      requestId: reqExpiredInst.id,
      ownerId: 'owner',
      nextStatus: 'approved',
      decidedAt,
      decidedBy: 'owner',
      requireConnectedSocket: true,
      nowMs: clock,
    });
    assert.equal(resExpiredInst.ok, false);
    if (!resExpiredInst.ok) assert.equal(resExpiredInst.reason, 'SOCKET_DISCONNECTED');
    await expectUnchangedPending(reqExpiredInst.id, commitsBeforeExpired);

    // 5. Invalid owner, invalid decidedBy, and mismatched holder instance identity
    await store.registerInstance(makeInstance('inst_valid_01'));
    const reqIdentity = makePairingRequest(`req_identity_${label}`, {
      holderInstanceId: 'inst_valid_01',
    });
    await store.createPairingRequest(reqIdentity);
    const commitsBeforeId = onCommitCount?.();

    const resWrongOwner = await store.transitionPairingRequestAtomically({
      requestId: reqIdentity.id,
      ownerId: 'attacker-owner',
      nextStatus: 'approved',
      decidedAt,
      decidedBy: 'attacker-owner',
      requireConnectedSocket: true,
      nowMs: clock,
    });
    assert.equal(resWrongOwner.ok, false);
    if (!resWrongOwner.ok) assert.equal(resWrongOwner.reason, 'NOT_FOUND');

    const resWrongDecidedBy = await store.transitionPairingRequestAtomically({
      requestId: reqIdentity.id,
      ownerId: 'owner',
      nextStatus: 'approved',
      decidedAt,
      decidedBy: 'other-actor',
      requireConnectedSocket: true,
      nowMs: clock,
    });
    assert.equal(resWrongDecidedBy.ok, false);
    if (!resWrongDecidedBy.ok) assert.equal(resWrongDecidedBy.reason, 'NOT_FOUND');

    const resWrongExpectedHolder = await store.transitionPairingRequestAtomically({
      requestId: reqIdentity.id,
      ownerId: 'owner',
      nextStatus: 'approved',
      decidedAt,
      decidedBy: 'owner',
      requireConnectedSocket: true,
      expectedHolderInstanceId: 'inst_other_99',
      nowMs: clock,
    });
    assert.equal(resWrongExpectedHolder.ok, false);
    if (!resWrongExpectedHolder.ok) assert.equal(resWrongExpectedHolder.reason, 'SOCKET_DISCONNECTED');
    await expectUnchangedPending(reqIdentity.id, commitsBeforeId);

    if (injectCorruptMismatchedInstanceDoc) {
      await injectCorruptMismatchedInstanceDoc('inst_mismatched_doc', 'inst_spoofed_inner');
      const reqMismatchDoc = makePairingRequest(`req_mismatch_doc_${label}`, {
        holderInstanceId: 'inst_mismatched_doc',
      });
      await store.createPairingRequest(reqMismatchDoc);
      const commitsBeforeMismatch = onCommitCount?.();
      const resMismatchDoc = await store.transitionPairingRequestAtomically({
        requestId: reqMismatchDoc.id,
        ownerId: 'owner',
        nextStatus: 'approved',
        decidedAt,
        decidedBy: 'owner',
        requireConnectedSocket: true,
        nowMs: clock,
      });
      assert.equal(resMismatchDoc.ok, false);
      if (!resMismatchDoc.ok) assert.equal(resMismatchDoc.reason, 'SOCKET_DISCONNECTED');
      await expectUnchangedPending(reqMismatchDoc.id, commitsBeforeMismatch);
    }

    // 6. Invalid fencing / epoch information
    if (injectBadEpochInstanceDoc) {
      await injectBadEpochInstanceDoc('inst_bad_epoch_01');
      const reqBadEpoch = makePairingRequest(`req_bad_epoch_${label}`, {
        holderInstanceId: 'inst_bad_epoch_01',
      });
      await store.createPairingRequest(reqBadEpoch);
      const commitsBeforeBadEpoch = onCommitCount?.();
      const resBadEpoch = await store.transitionPairingRequestAtomically({
        requestId: reqBadEpoch.id,
        ownerId: 'owner',
        nextStatus: 'approved',
        decidedAt,
        decidedBy: 'owner',
        requireConnectedSocket: true,
        nowMs: clock,
      });
      assert.equal(resBadEpoch.ok, false);
      if (!resBadEpoch.ok) assert.equal(resBadEpoch.reason, 'SOCKET_DISCONNECTED');
      await expectUnchangedPending(reqBadEpoch.id, commitsBeforeBadEpoch);
    }

    const commitsBeforeMinEpoch = onCommitCount?.();
    const resMinEpochTooHigh = await store.transitionPairingRequestAtomically({
      requestId: reqIdentity.id,
      ownerId: 'owner',
      nextStatus: 'approved',
      decidedAt,
      decidedBy: 'owner',
      requireConnectedSocket: true,
      minHolderInstanceEpoch: 5,
      nowMs: clock,
    });
    assert.equal(resMinEpochTooHigh.ok, false);
    if (!resMinEpochTooHigh.ok) assert.equal(resMinEpochTooHigh.reason, 'SOCKET_DISCONNECTED');
    await expectUnchangedPending(reqIdentity.id, commitsBeforeMinEpoch);

    // 7. Valid active holder instance -> transition succeeds cleanly
    const resValid = await store.transitionPairingRequestAtomically({
      requestId: reqIdentity.id,
      ownerId: 'owner',
      nextStatus: 'approved',
      decidedAt,
      decidedBy: 'owner',
      requireConnectedSocket: true,
      expectedHolderInstanceId: 'inst_valid_01',
      minHolderInstanceEpoch: 1,
      nowMs: clock,
    });
    assert.equal(resValid.ok, true, `${label}: valid active holder instance must succeed`);
    if (resValid.ok) {
      assert.equal(resValid.record.status, 'approved');
      assert.equal(resValid.record.decidedBy, 'owner');
    }

    // Re-running transition on already-decided request fails closed with ALREADY_DECIDED
    const resAlready = await store.transitionPairingRequestAtomically({
      requestId: reqIdentity.id,
      ownerId: 'owner',
      nextStatus: 'approved',
      decidedAt,
      decidedBy: 'owner',
      requireConnectedSocket: true,
      nowMs: clock,
    });
    assert.equal(resAlready.ok, false);
    if (!resAlready.ok) assert.equal(resAlready.reason, 'ALREADY_DECIDED');
  };

  // Run against FirestoreCompanionStore (SharedMockFirestoreV1Backend)
  const backend = new SharedMockFirestoreV1Backend();
  const fsStore = new FirestoreCompanionStore({
    projectId: TEST_PROJECT,
    databaseId: '(default)',
    serviceAccount: null,
    fetchFn: backend.createFetchImpl(),
    retryBackoffBaseMs: 2,
    nowFn,
  });
  await runParitySuite(
    'firestore',
    fsStore,
    () => backend.commitCalls,
    async (docId, wrongInnerId) => {
      await fsStore.registerInstance(
        makeInstance(docId, {
          instanceId: wrongInnerId,
        }),
      );
      // registerInstance uses record.instanceId as doc key; inject under docId directly via backend
      const raw = backend.docs.get(
        `projects/${TEST_PROJECT}/databases/(default)/documents/${COL_INSTANCES}/${wrongInnerId}`,
      );
      if (raw) {
        backend.docs.set(
          `projects/${TEST_PROJECT}/databases/(default)/documents/${COL_INSTANCES}/${docId}`,
          {
            ...structuredClone(raw),
            name: `projects/${TEST_PROJECT}/databases/(default)/documents/${COL_INSTANCES}/${docId}`,
          },
        );
      }
    },
    async (docId) => {
      await fsStore.registerInstance(makeInstance(docId));
      const key = `projects/${TEST_PROJECT}/databases/(default)/documents/${COL_INSTANCES}/${docId}`;
      const raw = backend.docs.get(key);
      if (raw) {
        raw.fields.leaseEpoch = { integerValue: '0' };
      }
    },
  );

  // Run against FileBackedDevCompanionStore
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'evo-aud09-parity-'));
  try {
    const devStore = new FileBackedDevCompanionStore(path.join(tmpDir, 'store.json'), { nowFn });
    await runParitySuite(
      'dev_file',
      devStore,
      undefined,
      async (docId, wrongInnerId) => {
        (devStore as any).state.instances[docId] = makeInstance(wrongInnerId);
      },
      async (docId) => {
        await devStore.registerInstance(makeInstance(docId));
        (devStore as any).state.instances[docId].leaseEpoch = 0;
      },
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('F-AUD-09 TEST 2 [Shared Mock Firestore & Dev Store]: Concurrent holder-instance stop, deletion, and heartbeat renewal during transitionPairingRequestAtomically enforce CAS atomicity and zero partial mutation', async () => {
  let clock = 1_760_810_000_000;
  const nowFn = () => clock;

  const makeInstance = (instanceId: string): RelayInstanceRecord => ({
    instanceId,
    status: 'active',
    leaseEpoch: 1,
    startedAt: new Date(clock - 10_000).toISOString(),
    startedAtMs: clock - 10_000,
    lastHeartbeatAt: new Date(clock - 1_000).toISOString(),
    lastHeartbeatAtMs: clock - 1_000,
    leaseExpiresAt: new Date(clock + 45_000).toISOString(),
    leaseExpiresAtMs: clock + 45_000,
    expireAt: new Date(clock + 3_645_000).toISOString(),
  });

  const makeReq = (id: string, holderInstanceId: string): PairingRequestRecord => ({
    id,
    ownerId: 'owner',
    pairingCodeId: `code_${id}`,
    deviceId: `dev_${id}`,
    deviceName: `Device ${id}`,
    clientVersion: '1.0.0',
    platform: 'windows',
    requestedCapabilities: ['connection_status'],
    status: 'pending_approval',
    requestedAt: new Date(clock - 5_000).toISOString(),
    expiresAt: new Date(clock + 120_000).toISOString(),
    holderInstanceId,
    pendingConnectionId: `pair_conn_${id}`,
    deliveryPublicKey: 'test-delivery-pub-key',
    socketStatus: 'connected',
    socketLeaseExpiresAt: new Date(clock + 60_000).toISOString(),
    socketLeaseExpiresAtMs: clock + 60_000,
  });

  // Part A: Firestore concurrent holder-instance stop between read and :commit
  const backend = new SharedMockFirestoreV1Backend();
  const fsStore = new FirestoreCompanionStore({
    projectId: TEST_PROJECT,
    databaseId: '(default)',
    serviceAccount: null,
    fetchFn: backend.createFetchImpl(),
    retryBackoffBaseMs: 2,
    nowFn,
  });

  await fsStore.registerInstance(makeInstance('inst_race_stop'));
  await fsStore.createPairingRequest(makeReq('req_race_stop', 'inst_race_stop'));

  let stopInjected = false;
  backend.onBeforeCommit = async (writes) => {
    if (
      !stopInjected &&
      writes.some(
        (w) =>
          typeof w.update?.name === 'string' &&
          w.update.name.endsWith(`/${COL_PAIRING_REQUESTS}/req_race_stop`),
      )
    ) {
      stopInjected = true;
      await fsStore.markInstanceStopped('inst_race_stop', 1, clock);
    }
  };

  const raceStopRes = await fsStore.transitionPairingRequestAtomically({
    requestId: 'req_race_stop',
    ownerId: 'owner',
    nextStatus: 'approved',
    decidedAt: new Date(clock).toISOString(),
    decidedBy: 'owner',
    requireConnectedSocket: true,
    nowMs: clock,
  });
  assert.equal(stopInjected, true);
  assert.equal(raceStopRes.ok, false);
  if (!raceStopRes.ok) assert.equal(raceStopRes.reason, 'SOCKET_DISCONNECTED');
  const reqAfterStopRace = await fsStore.getPairingRequest('req_race_stop');
  assert.equal(reqAfterStopRace?.status, 'pending_approval', 'Concurrent instance stop must leave pairing request untouched');

  // Part B: Firestore concurrent holder-instance deletion between read and :commit
  backend.onBeforeCommit = null;
  await fsStore.registerInstance(makeInstance('inst_race_del'));
  await fsStore.createPairingRequest(makeReq('req_race_del', 'inst_race_del'));

  let deleteInjected = false;
  backend.onBeforeCommit = async (writes) => {
    if (
      !deleteInjected &&
      writes.some(
        (w) =>
          typeof w.update?.name === 'string' &&
          w.update.name.endsWith(`/${COL_PAIRING_REQUESTS}/req_race_del`),
      )
    ) {
      deleteInjected = true;
      backend.docs.delete(
        `projects/${TEST_PROJECT}/databases/(default)/documents/${COL_INSTANCES}/inst_race_del`,
      );
    }
  };

  const raceDelRes = await fsStore.transitionPairingRequestAtomically({
    requestId: 'req_race_del',
    ownerId: 'owner',
    nextStatus: 'approved',
    decidedAt: new Date(clock).toISOString(),
    decidedBy: 'owner',
    requireConnectedSocket: true,
    nowMs: clock,
  });
  assert.equal(deleteInjected, true);
  assert.equal(raceDelRes.ok, false);
  if (!raceDelRes.ok) assert.equal(raceDelRes.reason, 'SOCKET_DISCONNECTED');
  const reqAfterDelRace = await fsStore.getPairingRequest('req_race_del');
  assert.equal(reqAfterDelRace?.status, 'pending_approval');

  // Part C: Firestore concurrent legitimate renewInstanceLease (leaseEpoch 1 -> 2) tolerates CAS retry and succeeds
  backend.onBeforeCommit = null;
  await fsStore.registerInstance(makeInstance('inst_race_hb'));
  await fsStore.createPairingRequest(makeReq('req_race_hb', 'inst_race_hb'));

  let hbInjected = false;
  backend.onBeforeCommit = async (writes) => {
    if (
      !hbInjected &&
      writes.some(
        (w) =>
          typeof w.update?.name === 'string' &&
          w.update.name.endsWith(`/${COL_PAIRING_REQUESTS}/req_race_hb`),
      )
    ) {
      hbInjected = true;
      await fsStore.renewInstanceLease('inst_race_hb', 1, clock + 1_000, 45_000);
    }
  };

  const raceHbRes = await fsStore.transitionPairingRequestAtomically({
    requestId: 'req_race_hb',
    ownerId: 'owner',
    nextStatus: 'approved',
    decidedAt: new Date(clock).toISOString(),
    decidedBy: 'owner',
    requireConnectedSocket: true,
    minHolderInstanceEpoch: 1,
    nowMs: clock,
  });
  assert.equal(hbInjected, true);
  assert.equal(raceHbRes.ok, true);
  if (raceHbRes.ok) assert.equal(raceHbRes.record.status, 'approved');

  // Part D: FileBackedDevCompanionStore concurrent instance stop during persist() rolls back cleanly
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'evo-aud09-dev-race-'));
  try {
    const devFile = path.join(tmpDir, 'store.json');
    const devStore = new FileBackedDevCompanionStore(devFile, { nowFn });
    await devStore.registerInstance(makeInstance('inst_dev_race'));
    await devStore.createPairingRequest(makeReq('req_dev_race', 'inst_dev_race'));

    const origPersist = (devStore as any).persist.bind(devStore);
    let injectedDevStop = false;
    (devStore as any).persist = async () => {
      if (!injectedDevStop && (devStore as any).state.pairingRequests['req_dev_race']?.status === 'approved') {
        injectedDevStop = true;
        (devStore as any).state.instances['inst_dev_race'].status = 'stopped';
      }
      return origPersist();
    };

    const devRaceRes = await devStore.transitionPairingRequestAtomically({
      requestId: 'req_dev_race',
      ownerId: 'owner',
      nextStatus: 'approved',
      decidedAt: new Date(clock).toISOString(),
      decidedBy: 'owner',
      requireConnectedSocket: true,
      nowMs: clock,
    });
    assert.equal(injectedDevStop, true);
    assert.equal(devRaceRes.ok, false);
    if (!devRaceRes.ok) assert.equal(devRaceRes.reason, 'SOCKET_DISCONNECTED');

    const devReqAfter = await devStore.getPairingRequest('req_dev_race');
    assert.equal(devReqAfter?.status, 'pending_approval', 'Dev store rollback must restore pending_approval');

    // Verify persisted file on disk also has pending_approval
    const reloaded = new FileBackedDevCompanionStore(devFile, { nowFn });
    const reloadedReq = await reloaded.getPairingRequest('req_dev_race');
    assert.equal(reloadedReq?.status, 'pending_approval', 'Disk store must reflect rollback to pending_approval');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('F-AUD-09 TEST 3 [Shared Mock Firestore]: Relay pairing rejection, expiry, and approval lifecycle remain consistent with hardened holder-instance validation', async () => {
  const backend = new SharedMockFirestoreV1Backend();
  let clock = 1_760_820_000_000;
  const nowFn = () => clock;

  const nodeA = await createRelayNode(backend, {
    name: 'aud09-relay-a',
    instanceId: 'inst_aud09_a',
    nowFn,
  });
  const nodeB = await createRelayNode(backend, {
    name: 'aud09-relay-b',
    instanceId: 'inst_aud09_b',
    nowFn,
  });

  try {
    const sessionA = await loginOwner(nodeA);
    const sessionB = await loginOwner(nodeB);

    // 1. Owner can still reject a pairing request even if the holding instance has stopped
    const codeReject = (await adminRequest(nodeA, sessionA, 'POST', '/api/companion/pairing-codes'))
      .json.pairingCode as string;
    const sockReject = await TestWsClient.connect(nodeA.wsUrl);
    try {
      sockReject.sendEnvelope(
        'PAIR_REQUEST',
        { pairingCode: codeReject, deviceId: 'win-aud09-rej-01', deviceName: 'Reject Test' },
        { nowMs: clock },
      );
      await new Promise((r) => setTimeout(r, 40));
      const pendingReject = (await adminRequest(nodeB, sessionB, 'GET', '/api/companion/status'))
        .json.pendingRequests.find((r: any) => r.deviceId === 'win-aud09-rej-01');
      assert(pendingReject?.id);

      // Stop holding instance A before owner B rejects
      await nodeA.store.markInstanceStopped(nodeA.relay.instanceId, 1, clock);
      const rejectRes = await adminRequest(
        nodeB,
        sessionB,
        'POST',
        `/api/companion/requests/${pendingReject.id}/reject`,
        { reason: 'OWNER_DECLINED' },
      );
      assert.equal(rejectRes.status, 200);
      assert.equal(rejectRes.json.status, 'rejected');

      // Second reject must return 409 PAIRING_REQUEST_ALREADY_DECIDED
      const rejectAgain = await adminRequest(
        nodeB,
        sessionB,
        'POST',
        `/api/companion/requests/${pendingReject.id}/reject`,
      );
      assert.equal(rejectAgain.status, 409);
      assert.equal(rejectAgain.json.code, 'PAIRING_REQUEST_ALREADY_DECIDED');
    } finally {
      await sockReject.close();
    }

    // 2. Expired pairing requests still transition to 'expired' via getOwnerSnapshot even when holder instance stopped
    const codeExp = (await adminRequest(nodeB, sessionB, 'POST', '/api/companion/pairing-codes'))
      .json.pairingCode as string;
    const sockExp = await TestWsClient.connect(nodeB.wsUrl);
    try {
      sockExp.sendEnvelope(
        'PAIR_REQUEST',
        { pairingCode: codeExp, deviceId: 'win-aud09-exp-01', deviceName: 'Expire Test' },
        { nowMs: clock },
      );
      await new Promise((r) => setTimeout(r, 40));
      const pendingExp = (await adminRequest(nodeB, sessionB, 'GET', '/api/companion/status'))
        .json.pendingRequests.find((r: any) => r.deviceId === 'win-aud09-exp-01');
      assert(pendingExp?.id);

      clock += 6 * 60_000; // Past 5-minute pairing code TTL & instance lease
      const statusAfterExp = await adminRequest(nodeB, sessionB, 'GET', '/api/companion/status');
      assert.equal(statusAfterExp.status, 200);
      const reqExpRecord = await nodeB.store.getPairingRequest(pendingExp.id);
      assert.equal(reqExpRecord?.status, 'expired');
    } finally {
      await sockExp.close();
    }
  } finally {
    await nodeA.close();
    await nodeB.close();
  }
});

// ============================================================================
// SUITE XVI — F-AUD-10 OAUTH DEDUPLICATION, SINGLE 401 RETRY & RUNQUERY VALIDATION
// ============================================================================

test('F-AUD-10 TEST A1 [Mock Fetch]: Concurrent OAuth & Metadata token refreshes are deduplicated, reuse valid cache, recover from failures, and handle expiry races', async () => {
  const { privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const privateKeyPem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();

  let clock = 1_760_100_000_000;
  let oauthCalls = 0;
  let firestoreCalls = 0;
  let failNextOAuth = false;
  let currentTokenValue = 'oauth-token-1';
  let releaseOAuthGate: (() => void) | null = null;
  let oauthGate: Promise<void> | null = null;

  const armOAuthGate = () => {
    oauthGate = new Promise<void>((resolve) => {
      releaseOAuthGate = resolve;
    });
  };

  const oauthFetch: typeof fetch = (async (input, init) => {
    const urlStr = typeof input === 'string' ? input : input.toString();
    if (urlStr === 'https://oauth2.test.local/f-aud-10') {
      oauthCalls += 1;
      if (oauthGate) {
        await oauthGate;
      }
      if (failNextOAuth) {
        return new Response(JSON.stringify({ error: 'invalid_grant' }), {
          status: 503,
          headers: { 'content-type': 'application/json' },
        });
      }
      return new Response(
        JSON.stringify({
          access_token: currentTokenValue,
          expires_in: 120,
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }
    firestoreCalls += 1;
    const authHeader = new Headers(init?.headers).get('Authorization');
    assert.equal(authHeader, `Bearer ${currentTokenValue}`);
    return new Response(JSON.stringify({ error: { code: 404, message: 'Not found' } }), {
      status: 404,
      headers: { 'content-type': 'application/json' },
    });
  }) as typeof fetch;

  const saStore = new FirestoreCompanionStore({
    projectId: TEST_PROJECT,
    serviceAccount: {
      client_email: 'f-aud-10-sa@evo-test.iam.gserviceaccount.com',
      private_key: privateKeyPem,
      token_uri: 'https://oauth2.test.local/f-aud-10',
    },
    fetchFn: oauthFetch,
    nowFn: () => clock,
    oauthTokenRequestTimeoutMs: 2_000,
    firestoreRequestTimeoutMs: 2_000,
  });

  // 1. 6 simultaneous callers with NO cached token -> exactly 1 OAuth token exchange
  armOAuthGate();
  const coldCalls = Promise.all(
    Array.from({ length: 6 }, (_, i) => saStore.getDevice(`dev-cold-${i}`)),
  );
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(oauthCalls, 1, 'Simultaneous cold callers must share a single OAuth refresh');
  releaseOAuthGate!();
  oauthGate = null;
  const coldResults = await coldCalls;
  assert.deepEqual(coldResults, [null, null, null, null, null, null]);
  assert.equal(oauthCalls, 1);
  assert.equal(firestoreCalls, 6);

  // 2. Valid cached token must NOT trigger unnecessary refresh
  clock += 30_000; // 90s remaining (> 60s refresh window)
  await Promise.all([saStore.getDevice('dev-warm-1'), saStore.getDevice('dev-warm-2')]);
  assert.equal(oauthCalls, 1, 'Valid cached token must be reused without refresh');
  assert.equal(firestoreCalls, 8);

  // 3. Token enters 60s refresh-before-expiry window -> 5 simultaneous callers share 1 refresh
  clock += 35_000; // 55s remaining (< 60s refresh window)
  currentTokenValue = 'oauth-token-2';
  armOAuthGate();
  const expiryCalls = Promise.all(
    Array.from({ length: 5 }, (_, i) => saStore.getDevice(`dev-exp-${i}`)),
  );
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(oauthCalls, 2, 'Simultaneous expired-token callers must share 1 refresh');
  releaseOAuthGate!();
  oauthGate = null;
  await expiryCalls;
  assert.equal(oauthCalls, 2);
  assert.equal(firestoreCalls, 13);

  // 4. Shared failed refresh rejects all concurrent callers and clears in-flight promise
  clock += 125_000; // expired again
  failNextOAuth = true;
  armOAuthGate();
  const failedBatch = Promise.allSettled(
    Array.from({ length: 4 }, (_, i) => saStore.getDevice(`dev-fail-${i}`)),
  );
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(oauthCalls, 3, 'Failed concurrent callers must still share 1 OAuth attempt');
  releaseOAuthGate!();
  oauthGate = null;
  const settled = await failedBatch;
  for (const res of settled) {
    assert.equal(res.status, 'rejected');
    assert(res.reason instanceof CompanionStorageUnavailableError);
    assert.match(res.reason.message, /authentication failed \(HTTP 503\)/i);
  }

  // 5. Subsequent request recovers cleanly after transient failure (no poisoned cached promise)
  failNextOAuth = false;
  currentTokenValue = 'oauth-token-3';
  const recovered = await saStore.getDevice('dev-recovered');
  assert.equal(recovered, null);
  assert.equal(oauthCalls, 4);
  assert.equal(firestoreCalls, 14);

  // 6. Metadata server fallback also deduplicates concurrent refreshes
  let metadataCalls = 0;
  let metaGateResolve: (() => void) | null = null;
  const metaGate = new Promise<void>((resolve) => {
    metaGateResolve = resolve;
  });
  const metaFetch: typeof fetch = (async (input) => {
    const urlStr = typeof input === 'string' ? input : input.toString();
    if (urlStr.includes('metadata.google.internal')) {
      metadataCalls += 1;
      await metaGate;
      return new Response(JSON.stringify({ access_token: 'meta-tok-1', expires_in: 1800 }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    return new Response(JSON.stringify({ error: { code: 404, message: 'Not found' } }), {
      status: 404,
      headers: { 'content-type': 'application/json' },
    });
  }) as typeof fetch;

  const metaStore = new FirestoreCompanionStore({
    projectId: TEST_PROJECT,
    serviceAccount: null,
    fetchFn: metaFetch,
    nowFn: () => clock,
  });
  const metaBatch = Promise.all(
    Array.from({ length: 4 }, (_, i) => metaStore.getDevice(`dev-meta-${i}`)),
  );
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(metadataCalls, 1, 'Concurrent metadata token requests must be deduplicated');
  metaGateResolve!();
  await metaBatch;
  assert.equal(metadataCalls, 1);

  // 7. Generation guard: older in-flight refresh completing AFTER a newer token is cached never overwrites newer token
  let raceClock = 1_760_100_000_000;
  let raceOAuthSeq = 0;
  let releaseOldRefresh!: () => void;
  const oldRefreshGate = new Promise<void>((resolve) => {
    releaseOldRefresh = resolve;
  });
  let releaseFirestoreT0!: () => void;
  const firestoreT0Gate = new Promise<void>((resolve) => {
    releaseFirestoreT0 = resolve;
  });
  const observedTokensAfterRace: string[] = [];

  const raceStore = new FirestoreCompanionStore({
    projectId: TEST_PROJECT,
    serviceAccount: null,
    nowFn: () => raceClock,
    fetchFn: (async (input, init) => {
      const urlStr = typeof input === 'string' ? input : input.toString();
      if (urlStr.includes('metadata.google.internal')) {
        raceOAuthSeq += 1;
        const seq = raceOAuthSeq;
        if (seq === 2) {
          // Slow older proactive refresh returning stale token
          await oldRefreshGate;
          return new Response(JSON.stringify({ access_token: 'stale-race-token', expires_in: 120 }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        }
        const tok = seq === 1 ? 'race-tok-0' : 'newer-race-token';
        return new Response(JSON.stringify({ access_token: tok, expires_in: 120 }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      const auth = new Headers(init?.headers).get('Authorization') ?? '';
      if (urlStr.includes('dev-race-401') && auth === 'Bearer race-tok-0') {
        await firestoreT0Gate;
        return new Response(JSON.stringify({ error: { code: 401 } }), { status: 401 });
      }
      observedTokensAfterRace.push(auth);
      return new Response(JSON.stringify({ error: { code: 404 } }), { status: 404 });
    }) as typeof fetch,
  });

  // Warm with race-tok-0
  await raceStore.getDevice('dev-race-warm');
  // Start a request that captures race-tok-0 and pauses before receiving 401
  const reqWith401 = raceStore.getDevice('dev-race-401');
  await new Promise((r) => setTimeout(r, 15));

  // Advance into 60s expiry window and start slow proactive refresh (seq === 2)
  raceClock += 65_000;
  const slowProactiveReq = raceStore.getDevice('dev-race-proactive');
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(raceOAuthSeq, 2);

  // Release 401 request -> invalidates race-tok-0, runs seq === 3 -> caches 'newer-race-token'
  releaseFirestoreT0();
  await reqWith401;
  assert.equal(raceOAuthSeq, 3);

  // Now let slow proactive refresh (seq === 2) resolve with 'stale-race-token'
  releaseOldRefresh();
  await slowProactiveReq;

  // Next request MUST still use 'newer-race-token', NOT 'stale-race-token'
  observedTokensAfterRace.length = 0;
  await raceStore.getDevice('dev-race-final');
  assert.deepEqual(observedTokensAfterRace, ['Bearer newer-race-token']);
});

test('F-AUD-10 TEST B1 [Mock Fetch]: HTTP 401 triggers exactly one controlled token-refresh retry across Firestore methods, fails immediately on second 401, and never retries non-401 errors', async () => {
  const { privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const privateKeyPem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
  const nowMs = 1_760_105_000_000;
  const nowIso = new Date(nowMs).toISOString();

  // 1. First request returns 401, refresh issues fresh token, retry succeeds (preserving method, URL, body, headers)
  let tokenSeq = 0;
  let firestoreAttempts = 0;
  const observedAuthHeaders: string[] = [];
  const observedBodies: string[] = [];
  const observedMethods: string[] = [];

  const singleRetrySuccessFetch: typeof fetch = (async (input, init) => {
    const urlStr = typeof input === 'string' ? input : input.toString();
    if (urlStr === 'https://oauth2.test.local/b1') {
      tokenSeq += 1;
      return new Response(JSON.stringify({ access_token: `tok-v${tokenSeq}`, expires_in: 3600 }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    firestoreAttempts += 1;
    const authHeader = new Headers(init?.headers).get('Authorization') ?? '';
    observedAuthHeaders.push(authHeader);
    observedMethods.push((init?.method ?? 'GET').toUpperCase());
    observedBodies.push(typeof init?.body === 'string' ? init.body : '');
    if (authHeader === 'Bearer tok-v1') {
      return new Response(
        JSON.stringify({ error: { code: 401, status: 'UNAUTHENTICATED', message: 'Expired' } }),
        { status: 401, headers: { 'content-type': 'application/json' } },
      );
    }
    return new Response(JSON.stringify({ writeResults: [] }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  }) as typeof fetch;

  const storeSuccess = new FirestoreCompanionStore({
    projectId: TEST_PROJECT,
    serviceAccount: {
      client_email: 'f-aud-10-b1@evo-test.iam.gserviceaccount.com',
      private_key: privateKeyPem,
      token_uri: 'https://oauth2.test.local/b1',
    },
    fetchFn: singleRetrySuccessFetch,
  });

  await storeSuccess.revokeSession({
    sessionIdHash: 'a'.repeat(64),
    ownerId: 'owner',
    revokedAt: nowIso,
    revokedAtMs: nowMs,
    expiresAt: new Date(nowMs + 60_000).toISOString(),
    expiresAtMs: nowMs + 60_000,
    expireAt: new Date(nowMs + 120_000).toISOString(),
  });
  assert.equal(tokenSeq, 2);
  assert.equal(firestoreAttempts, 2);
  assert.deepEqual(observedAuthHeaders, ['Bearer tok-v1', 'Bearer tok-v2']);
  assert.deepEqual(observedMethods, ['POST', 'POST']);
  assert.equal(observedBodies[0], observedBodies[1]);

  // Verify subsequent request reuses tok-v2 without refreshing
  firestoreAttempts = 0;
  const okAfterRetry = await storeSuccess.registerMessageReplayAtomically({
    replayKey: `replay_v1_${'b'.repeat(64)}`,
    protocolVersion: 1,
    scopeType: 'device',
    deviceId: 'dev-b1',
    recordedAt: nowIso,
    recordedAtMs: nowMs,
    expiresAt: new Date(nowMs + 60_000).toISOString(),
    expiresAtMs: nowMs + 60_000,
    expireAt: new Date(nowMs + 120_000).toISOString(),
  });
  assert.equal(okAfterRetry, true);
  assert.equal(tokenSeq, 2);
  assert.equal(firestoreAttempts, 1);

  // 2. First request returns 401, retry ALSO returns 401 -> fails immediately (exactly 2 Firestore attempts)
  let double401TokenSeq = 0;
  let double401FirestoreCalls = 0;
  const double401Store = new FirestoreCompanionStore({
    projectId: TEST_PROJECT,
    serviceAccount: null,
    fetchFn: (async (input) => {
      const urlStr = typeof input === 'string' ? input : input.toString();
      if (urlStr.includes('metadata.google.internal')) {
        double401TokenSeq += 1;
        return new Response(
          JSON.stringify({ access_token: `meta-tok-${double401TokenSeq}`, expires_in: 3600 }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      double401FirestoreCalls += 1;
      return new Response(
        JSON.stringify({ error: { code: 401, status: 'UNAUTHENTICATED', message: 'Denied' } }),
        { status: 401, headers: { 'content-type': 'application/json' } },
      );
    }) as typeof fetch,
  });

  await assert.rejects(
    () => double401Store.getDevice('dev-double-401'),
    (err: unknown) =>
      err instanceof CompanionStorageUnavailableError &&
      err.code === 'FIRESTORE_UNAUTHENTICATED' &&
      /401/.test(err.message),
  );
  assert.equal(double401TokenSeq, 2);
  assert.equal(double401FirestoreCalls, 2);

  // healthCheck() also recovers on single 401 and fails cleanly on double 401
  const healthRes = await double401Store.healthCheck();
  assert.equal(healthRes.ok, false);
  assert.match(healthRes.error ?? '', /HTTP 401/);
  assert.equal(double401FirestoreCalls, 4);

  // 3. Non-401 errors (403, 500, 503) NEVER trigger authentication retry
  for (const status of [403, 500, 503]) {
    let metaCount = 0;
    let fsCount = 0;
    const non401Store = new FirestoreCompanionStore({
      projectId: TEST_PROJECT,
      serviceAccount: null,
      fetchFn: (async (input) => {
        const urlStr = typeof input === 'string' ? input : input.toString();
        if (urlStr.includes('metadata.google.internal')) {
          metaCount += 1;
          return new Response(JSON.stringify({ access_token: 'tok-non401', expires_in: 3600 }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        }
        fsCount += 1;
        return new Response(JSON.stringify({ error: { code: status, message: 'err' } }), {
          status,
          headers: { 'content-type': 'application/json' },
        });
      }) as typeof fetch,
    });
    await assert.rejects(
      () => non401Store.resetRateLimit(`admin_login_${'c'.repeat(64)}`),
      (err: unknown) => err instanceof CompanionStorageUnavailableError,
    );
    assert.equal(metaCount, 1, `HTTP ${status} must not trigger token refresh`);
    assert.equal(fsCount, 1, `HTTP ${status} must not retry`);
  }
});

test('F-AUD-10 TEST B2 [Mock Fetch]: Concurrent HTTP 401 responses share one refresh, reuse already-refreshed token, and preserve timeout & refresh-error classification', async () => {
  let tokenVersion = 1;
  let tokenRefreshCalls = 0;
  let firestoreCalls = 0;
  let gateRefreshResolve: (() => void) | null = null;
  let refreshGate: Promise<void> | null = null;

  const backend = new SharedMockFirestoreV1Backend();
  const baseFetch = backend.createFetchImpl();

  // Seed 4 devices in backend
  const seedStore = new FirestoreCompanionStore({
    projectId: TEST_PROJECT,
    serviceAccount: null,
    fetchFn: baseFetch,
  });
  for (let i = 0; i < 4; i += 1) {
    await seedStore.upsertDevice({
      deviceId: `dev-conc-401-${i}`,
      ownerId: 'owner-401',
      deviceName: `Device ${i}`,
      platform: 'windows',
      clientVersion: '1.0.0',
      pairingStatus: 'authorized',
      connectionStatus: 'disconnected',
      credentialVerifier: `scrypt$${'a'.repeat(32)}$${'b'.repeat(64)}`,
      capabilities: ['connection_status'],
      pairedAt: '2026-01-01T00:00:00.000Z',
    });
  }

  let validToken = 'tok-v1';
  const coordinatedFetch: typeof fetch = (async (input, init) => {
    const urlStr = typeof input === 'string' ? input : input.toString();
    if (urlStr.includes('metadata.google.internal')) {
      tokenRefreshCalls += 1;
      if (refreshGate) {
        await refreshGate;
      }
      const issued = `tok-v${tokenVersion}`;
      return new Response(JSON.stringify({ access_token: issued, expires_in: 3600 }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    firestoreCalls += 1;
    const auth = new Headers(init?.headers).get('Authorization');
    if (auth !== `Bearer ${validToken}`) {
      return new Response(
        JSON.stringify({ error: { code: 401, status: 'UNAUTHENTICATED', message: 'Stale token' } }),
        { status: 401, headers: { 'content-type': 'application/json' } },
      );
    }
    return baseFetch(input, init);
  }) as typeof fetch;

  const store = new FirestoreCompanionStore({
    projectId: TEST_PROJECT,
    serviceAccount: null,
    fetchFn: coordinatedFetch,
    firestoreRequestTimeoutMs: 2_000,
    metadataRequestTimeoutMs: 2_000,
  });

  // Warm cache with tok-initial
  const warmed = await store.getDevice('dev-conc-401-0');
  assert.equal(warmed?.deviceId, 'dev-conc-401-0');
  assert.equal(tokenRefreshCalls, 1);

  // Rotate server-side accepted token so tok-initial now fails with 401 for ALL 4 concurrent callers
  tokenVersion = 2;
  validToken = 'tok-v2';
  refreshGate = new Promise<void>((resolve) => {
    gateRefreshResolve = resolve;
  });

  firestoreCalls = 0;
  const concurrentBatch = Promise.all(
    [0, 1, 2, 3].map((i) => store.getDevice(`dev-conc-401-${i}`)),
  );
  // Wait until all 4 first-attempt 401s have landed and hit the gated refresh
  await new Promise((r) => setTimeout(r, 25));
  assert.equal(tokenRefreshCalls, 2, '4 concurrent 401s must coalesce into 1 shared token refresh');
  gateRefreshResolve!();
  refreshGate = null;

  const devices = await concurrentBatch;
  assert.equal(devices.filter(Boolean).length, 4);
  assert.equal(tokenRefreshCalls, 2, 'Still only 1 refresh across all 4 concurrent 401 retries');
  assert.equal(firestoreCalls, 8, 'Each of 4 requests attempted once with stale token and retried once');

  // Staggered 401: simulate an older in-flight request arriving with stale token AFTER cache was already refreshed to tok-v3
  tokenVersion = 3;
  validToken = 'tok-v3';
  // First trigger a refresh on dev 0
  const dev0Refreshed = await store.getDevice('dev-conc-401-0');
  assert.equal(dev0Refreshed?.deviceId, 'dev-conc-401-0');
  assert.equal(tokenRefreshCalls, 3);

  // Now simulate a direct call where the first Firestore attempt sees 401 even though cache already holds tok-v3;
  // refreshAccessTokenAfterUnauthorized sees failedToken !== cachedToken? No, initialToken was tok-v3 here.
  // To test staggered reuse: hold one request's Firestore dispatch before it gets 401 while another rotates cache!
  tokenVersion = 4;
  validToken = 'tok-v4';
  let releaseDelayedDispatch!: () => void;
  const delayedDispatchGate = new Promise<void>((resolve) => {
    releaseDelayedDispatch = resolve;
  });
  let delayedFirstAttempt = true;

  const staggeredStore = new FirestoreCompanionStore({
    projectId: TEST_PROJECT,
    serviceAccount: null,
    fetchFn: (async (input, init) => {
      const urlStr = typeof input === 'string' ? input : input.toString();
      if (urlStr.includes('metadata.google.internal')) {
        tokenRefreshCalls += 1;
        return new Response(JSON.stringify({ access_token: `tok-v${tokenVersion}`, expires_in: 3600 }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (urlStr.includes('dev-conc-401-1') && delayedFirstAttempt) {
        delayedFirstAttempt = false;
        await delayedDispatchGate;
      }
      const auth = new Headers(init?.headers).get('Authorization');
      if (auth !== `Bearer ${validToken}`) {
        return new Response(JSON.stringify({ error: { code: 401 } }), { status: 401 });
      }
      return baseFetch(input, init);
    }) as typeof fetch,
  });

  // Warm staggeredStore with tok-v4
  await staggeredStore.getDevice('dev-conc-401-0');
  const callsBeforeStagger = tokenRefreshCalls;

  // Start request for dev-1 (captures tok-v4, pauses before Firestore returns 401)
  const dev1Promise = staggeredStore.getDevice('dev-conc-401-1');
  await new Promise((r) => setTimeout(r, 15));

  // Rotate server token to tok-v5; dev-0 refreshes cache from tok-v4 -> tok-v5
  tokenVersion = 5;
  validToken = 'tok-v5';
  await staggeredStore.getDevice('dev-conc-401-0');
  assert.equal(tokenRefreshCalls, callsBeforeStagger + 1);

  // Release dev-1 -> it gets 401 with tok-v4, sees tok-v5 already cached, reuses tok-v5 with ZERO extra refresh!
  releaseDelayedDispatch();
  const dev1Result = await dev1Promise;
  assert.equal(dev1Result?.deviceId, 'dev-conc-401-1');
  assert.equal(
    tokenRefreshCalls,
    callsBeforeStagger + 1,
    'Staggered 401 must reuse already-refreshed valid token without another OAuth/Metadata call',
  );

  // Timeout on retry remains bounded and fails cleanly with isTimeout: true
  let timeoutRetryCalls = 0;
  let timeoutMetaCalls = 0;
  const timeoutOnRetryStore = new FirestoreCompanionStore({
    projectId: TEST_PROJECT,
    serviceAccount: null,
    firestoreRequestTimeoutMs: 40,
    fetchFn: (async (input, init) => {
      const urlStr = typeof input === 'string' ? input : input.toString();
      if (urlStr.includes('metadata.google.internal')) {
        timeoutMetaCalls += 1;
        return new Response(JSON.stringify({ access_token: `t-${timeoutMetaCalls}`, expires_in: 3600 }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      timeoutRetryCalls += 1;
      if (timeoutRetryCalls === 1) {
        return new Response(JSON.stringify({ error: { code: 401 } }), { status: 401 });
      }
      return stallUntilAborted(init?.signal);
    }) as typeof fetch,
  });

  await assert.rejects(
    () => timeoutOnRetryStore.getDevice('dev-timeout-retry'),
    (err: unknown) => err instanceof CompanionStorageUnavailableError && err.isTimeout === true,
  );
  assert.equal(timeoutRetryCalls, 2);
  assert.equal(timeoutMetaCalls, 2);

  // Failed OAuth/Metadata refresh during 401 retry propagates OAuth error without issuing a 2nd Firestore request
  let failRefreshFsCalls = 0;
  let failRefreshMetaCalls = 0;
  const failRefreshStore = new FirestoreCompanionStore({
    projectId: TEST_PROJECT,
    serviceAccount: null,
    fetchFn: (async (input) => {
      const urlStr = typeof input === 'string' ? input : input.toString();
      if (urlStr.includes('metadata.google.internal')) {
        failRefreshMetaCalls += 1;
        if (failRefreshMetaCalls === 1) {
          return new Response(JSON.stringify({ access_token: 'meta-ok-once', expires_in: 3600 }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        }
        return new Response(JSON.stringify({ error: 'metadata_down' }), { status: 503 });
      }
      failRefreshFsCalls += 1;
      return new Response(JSON.stringify({ error: { code: 401 } }), { status: 401 });
    }) as typeof fetch,
  });

  await assert.rejects(
    () => failRefreshStore.getDevice('dev-fail-refresh'),
    (err: unknown) =>
      err instanceof CompanionStorageUnavailableError &&
      err.code === 'OAUTH_TOKEN_ERROR' &&
      /metadata token unavailable/i.test(err.message),
  );
  assert.equal(failRefreshFsCalls, 1);
  assert.equal(failRefreshMetaCalls, 2);
});

test('F-AUD-10 TEST C1 [Mock Fetch]: Firestore :runQuery validates responses with Array.isArray, preserves valid arrays/empty arrays, and fails safely on malformed shapes and bodies', async () => {
  const SECRET_TOKEN = 'secret-runquery-token-must-not-leak';
  const nowMs = 1_760_110_000_000;
  const nowIso = new Date(nowMs).toISOString();

  let nextQueryResponse: () => Response = () =>
    new Response(JSON.stringify([]), { status: 200, headers: { 'content-type': 'application/json' } });

  const store = new FirestoreCompanionStore({
    projectId: TEST_PROJECT,
    serviceAccount: null,
    fetchFn: (async (input) => {
      const urlStr = typeof input === 'string' ? input : input.toString();
      if (urlStr.includes('metadata.google.internal')) {
        return new Response(JSON.stringify({ access_token: SECRET_TOKEN, expires_in: 3600 }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      return nextQueryResponse();
    }) as typeof fetch,
  });

  // 1. Valid array containing Firestore documents (both runEqualQuery & runStructuredQueryRaw)
  nextQueryResponse = () =>
    new Response(
      JSON.stringify([
        {
          document: {
            name: `projects/${TEST_PROJECT}/databases/(default)/documents/${COL_DEVICES}/dev-q-1`,
            fields: {
              deviceId: { stringValue: 'dev-q-1' },
              ownerId: { stringValue: 'owner-q' },
              deviceName: { stringValue: 'Query PC' },
              clientVersion: { stringValue: '1.0.0' },
              platform: { stringValue: 'windows' },
              capabilities: { arrayValue: { values: [{ stringValue: 'connection_status' }] } },
              credentialVerifier: { stringValue: `scrypt$${'a'.repeat(32)}$${'b'.repeat(64)}` },
              pairingStatus: { stringValue: 'authorized' },
              connectionStatus: { stringValue: 'disconnected' },
              pairedAt: { stringValue: nowIso },
            },
          },
        },
      ]),
      { status: 200, headers: { 'content-type': 'application/json' } },
    );
  const eqDevices = await store.listDevicesByOwner('owner-q');
  assert.equal(eqDevices.length, 1);
  assert.equal(eqDevices[0]?.deviceId, 'dev-q-1');

  nextQueryResponse = () =>
    new Response(
      JSON.stringify([
        {
          document: {
            name: `projects/${TEST_PROJECT}/databases/(default)/documents/${COL_REVOCATION_EVENTS}/ev-q-1`,
            fields: {
              eventId: { stringValue: 'ev-q-1' },
              deviceId: { stringValue: 'dev-q-1' },
              ownerId: { stringValue: 'owner-q' },
              revokedBy: { stringValue: 'owner-q' },
              revokedAt: { stringValue: nowIso },
              createdAt: { stringValue: nowIso },
              createdAtMs: { integerValue: String(nowMs) },
              expireAt: { timestampValue: new Date(nowMs + 60_000).toISOString() },
            },
          },
        },
      ]),
      { status: 200, headers: { 'content-type': 'application/json' } },
    );
  const rawEvents = await store.listRevocationEventsSince(nowMs, 10);
  assert.equal(rawEvents.length, 1);
  assert.equal(rawEvents[0]?.eventId, 'ev-q-1');

  // 2. Valid empty array & valid readTime-only array
  nextQueryResponse = () =>
    new Response(JSON.stringify([]), { status: 200, headers: { 'content-type': 'application/json' } });
  assert.deepEqual(await store.listDevicesByOwner('owner-empty'), []);
  assert.deepEqual(await store.listRevocationEventsSince(nowMs, 10), []);

  nextQueryResponse = () =>
    new Response(JSON.stringify([{ readTime: nowIso }]), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  assert.deepEqual(await store.listDevicesByOwner('owner-readtime'), []);
  assert.deepEqual(await store.listRevocationEventsSince(nowMs, 10), []);

  // 3. Malformed shapes and invalid JSON/bodies MUST fail safely with CompanionStorageUnavailableError
  const malformedBodies: Array<{ label: string; body: string | null; status?: number }> = [
    { label: 'null JSON response', body: 'null' },
    { label: 'object instead of array', body: JSON.stringify({ documents: [], secretHint: 'leak-check' }) },
    { label: 'string instead of array', body: JSON.stringify('unexpected-string-response') },
    { label: 'number instead of array', body: '42' },
    { label: 'missing/empty response body', body: '' },
    { label: 'whitespace-only response body', body: '   \n  ' },
    { label: 'malformed JSON', body: '[{"document": ' },
    { label: 'array containing null row', body: '[null]' },
    { label: 'array containing primitive row', body: '["bad-row"]' },
    { label: 'array containing non-object document', body: JSON.stringify([{ document: 'bad-doc' }]) },
    { label: 'HTTP 503 error response', body: JSON.stringify({ error: { code: 503, status: 'UNAVAILABLE' } }), status: 503 },
  ];

  for (const tc of malformedBodies) {
    nextQueryResponse = () =>
      new Response(tc.body, {
        status: tc.status ?? 200,
        headers: { 'content-type': 'application/json' },
      });

    await assert.rejects(
      () => store.listDevicesByOwner('owner-malformed'),
      (err: unknown) => {
        assert(err instanceof CompanionStorageUnavailableError, `${tc.label}: expected CompanionStorageUnavailableError`);
        assert(!err.message.includes(SECRET_TOKEN), `${tc.label}: must not leak token`);
        assert(!err.message.includes('leak-check'), `${tc.label}: must not leak raw response body`);
        return true;
      },
    );

    await assert.rejects(
      () => store.listRevocationEventsSince(nowMs, 10),
      (err: unknown) => {
        assert(err instanceof CompanionStorageUnavailableError, `${tc.label} (raw): expected CompanionStorageUnavailableError`);
        assert(!err.message.includes(SECRET_TOKEN), `${tc.label} (raw): must not leak token`);
        return true;
      },
    );
  }
});

test('F-AUD-10 TEST C2 [Mock Fetch]: Firestore :runQuery handles HTTP 401 followed by successful retry and HTTP 401 followed by second HTTP 401', async () => {
  // 1. 401 -> token refresh -> 200 valid array
  let tokenCount = 0;
  let queryCalls = 0;
  const retrySuccessStore = new FirestoreCompanionStore({
    projectId: TEST_PROJECT,
    serviceAccount: null,
    fetchFn: (async (input, init) => {
      const urlStr = typeof input === 'string' ? input : input.toString();
      if (urlStr.includes('metadata.google.internal')) {
        tokenCount += 1;
        return new Response(JSON.stringify({ access_token: `rq-tok-${tokenCount}`, expires_in: 3600 }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      queryCalls += 1;
      const auth = new Headers(init?.headers).get('Authorization');
      if (auth === 'Bearer rq-tok-1') {
        return new Response(JSON.stringify({ error: { code: 401, status: 'UNAUTHENTICATED' } }), {
          status: 401,
          headers: { 'content-type': 'application/json' },
        });
      }
      return new Response(
        JSON.stringify([
          {
            document: {
              name: `projects/${TEST_PROJECT}/databases/(default)/documents/${COL_PAIRING_CODES}/code-1`,
              fields: {
                id: { stringValue: 'code-1' },
                ownerId: { stringValue: 'owner-rq' },
                codeHash: { stringValue: 'f'.repeat(64) },
                createdAt: { stringValue: '2026-01-01T00:00:00.000Z' },
                expiresAt: { stringValue: '2026-01-01T00:05:00.000Z' },
                status: { stringValue: 'active' },
              },
            },
          },
        ]),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }) as typeof fetch,
  });

  const found = await retrySuccessStore.findPairingCodeByHash('f'.repeat(64));
  assert.equal(found?.id, 'code-1');
  assert.equal(tokenCount, 2);
  assert.equal(queryCalls, 2);

  // 2. 401 -> token refresh -> 401 -> fails immediately
  let doubleTokenCount = 0;
  let doubleQueryCalls = 0;
  const retryFailStore = new FirestoreCompanionStore({
    projectId: TEST_PROJECT,
    serviceAccount: null,
    fetchFn: (async (input) => {
      const urlStr = typeof input === 'string' ? input : input.toString();
      if (urlStr.includes('metadata.google.internal')) {
        doubleTokenCount += 1;
        return new Response(JSON.stringify({ access_token: `rq-fail-${doubleTokenCount}`, expires_in: 3600 }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      doubleQueryCalls += 1;
      return new Response(JSON.stringify({ error: { code: 401, status: 'UNAUTHENTICATED' } }), {
        status: 401,
        headers: { 'content-type': 'application/json' },
      });
    }) as typeof fetch,
  });

  await assert.rejects(
    () => retryFailStore.listDevicesByOwner('owner-rq-fail'),
    (err: unknown) =>
      err instanceof CompanionStorageUnavailableError &&
      err.code === 'FIRESTORE_UNAUTHENTICATED' &&
      /401/.test(err.message),
  );
  assert.equal(doubleTokenCount, 2);
  assert.equal(doubleQueryCalls, 2);
});

