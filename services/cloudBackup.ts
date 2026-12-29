import {
  collection,
  doc,
  getDoc,
  getDocs,
  setDoc,
  updateDoc,
  deleteDoc,
  writeBatch,
  query,
  orderBy,
  limit
} from 'firebase/firestore';
import { get, set } from 'idb-keyval';
import { db as fdb, auth } from '../firebase';
import { db } from './database';
import {
  BackupAlertSummary,
  BackupCounts,
  BackupEnvelopeV2,
  BackupPayloadData,
  BackupStatusDoc,
  BackupTier,
  BackupTrigger,
  BackupVerificationResult,
  CloudBackupMeta,
  Configuration,
  RestoreMode
} from '../types';

const CHUNK_SIZE = 600000;
const STATUS_DOC_PATH = ['backup_meta', 'status'] as const;
const BACKUPS_COLLECTION = 'backups';
const ADMIN_EMAIL = 'kdeleflie@gmail.com';

const LOCAL_KEYS = {
  CLIENTS: 'groom_clients',
  APPOINTMENTS: 'groom_appointments',
  INVOICES: 'groom_invoices',
  PRODUCT_INVOICES: 'groom_product_invoices',
  INTERNAL_RECORDS: 'groom_internal_records',
  AUDIT: 'groom_audit_log',
  CONFIG: 'groom_config',
  BACKUP_STATUS_CACHE: 'kanine_backup_status_cache'
};

export const RETENTION_LIMITS: Record<BackupTier, number> = {
  daily: 7,
  weekly: 4,
  monthly: 12,
  manual: 5,
  pre_restore: 3
};

export const isVerifiedAdminUser = (): boolean => {
  const user = auth.currentUser;
  return Boolean(user && user.emailVerified && user.email === ADMIN_EMAIL);
};

export const createEmptyStatus = (nowIso = new Date().toISOString()): BackupStatusDoc => ({
  last_daily_key: null,
  last_daily_at: null,
  last_daily_id: null,
  last_weekly_key: null,
  last_weekly_at: null,
  last_weekly_id: null,
  last_monthly_key: null,
  last_monthly_at: null,
  last_monthly_id: null,
  last_manual_at: null,
  last_local_export_at: null,
  last_backup_id: null,
  last_checksum: null,
  last_size_bytes: 0,
  last_status: 'ok',
  last_error: null,
  updated_at: nowIso
});

export const formatBytes = (bytes: number): string => {
  if (!bytes || bytes <= 0) return '0 o';
  if (bytes < 1024) return `${bytes} o`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} Ko`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} Mo`;
};

export const getPeriodKeys = (date = new Date()): { daily: string; weekly: string; monthly: string } => {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  const daily = `${year}-${month}-${day}`;
  const monthly = `${year}-${month}`;

  // ISO-8601 week (Thursday rule)
  const utcDate = new Date(Date.UTC(date.getFullYear(), date.getMonth(), date.getDate()));
  const dayNum = utcDate.getUTCDay() || 7;
  utcDate.setUTCDate(utcDate.getUTCDate() + 4 - dayNum);
  const isoYear = utcDate.getUTCFullYear();
  const yearStart = new Date(Date.UTC(isoYear, 0, 1));
  const weekNum = Math.ceil(((utcDate.getTime() - yearStart.getTime()) / 86400000 + 1) / 7);
  const weekly = `${isoYear}-W${String(weekNum).padStart(2, '0')}`;

  return { daily, weekly, monthly };
};

const sortById = <T extends { id?: string; timestamp?: string }>(items: T[]): T[] => {
  return [...items].sort((a, b) => {
    const ka = String(a?.id ?? a?.timestamp ?? '');
    const kb = String(b?.id ?? b?.timestamp ?? '');
    return ka.localeCompare(kb);
  });
};

export const canonicalizeValue = (val: any): any => {
  if (val === null || val === undefined) return val;
  if (Array.isArray(val)) return val.map(canonicalizeValue);
  if (typeof val === 'object') {
    const sorted: Record<string, any> = {};
    Object.keys(val)
      .sort()
      .forEach((k) => {
        if (val[k] !== undefined) {
          sorted[k] = canonicalizeValue(val[k]);
        }
      });
    return sorted;
  }
  return val;
};

export const canonicalStringify = (value: any): string => {
  return JSON.stringify(canonicalizeValue(value));
};

export const sha256Hex = async (text: string): Promise<string> => {
  const buffer = new TextEncoder().encode(text);
  const digest = await crypto.subtle.digest('SHA-256', buffer);
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
};

const isDataUriBlob = (v: unknown): boolean => {
  return typeof v === 'string' && (v.startsWith('data:image/') || v.startsWith('data:video/') || v.startsWith('data:application/pdf') || (v.startsWith('data:') && v.length > 1024));
};

const stripMediaBlobsDeep = (val: any): any => {
  if (val === null || val === undefined) return val;
  if (Array.isArray(val)) return val.map(stripMediaBlobsDeep);
  if (typeof val === 'object') {
    const out: Record<string, any> = {};
    Object.keys(val).forEach((k) => {
      const v = val[k];
      if (v === undefined) return;
      if (isDataUriBlob(v)) return;
      out[k] = stripMediaBlobsDeep(v);
    });
    return out;
  }
  return val;
};

const chunkString = (str: string, size = CHUNK_SIZE): string[] => {
  if (!str) return [''];
  const chunks: string[] = [];
  for (let i = 0; i < str.length; i += size) {
    chunks.push(str.slice(i, i + size));
  }
  return chunks;
};

const makeChunkId = (index: number): string => `chunk_${String(index).padStart(4, '0')}`;

const makeBackupId = (trigger: BackupTrigger): string => {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const rand = Math.random().toString(36).slice(2, 7);
  return `bk_${trigger}_${stamp}_${rand}`;
};

const computeCounts = (data: BackupPayloadData): BackupCounts => ({
  clients: Array.isArray(data.clients) ? data.clients.length : 0,
  appointments: Array.isArray(data.appointments) ? data.appointments.length : 0,
  invoices: Array.isArray(data.invoices) ? data.invoices.length : 0,
  productInvoices: Array.isArray(data.productInvoices) ? data.productInvoices.length : 0,
  internalRecords: Array.isArray(data.internalRecords) ? data.internalRecords.length : 0,
  auditLog: Array.isArray(data.auditLog) ? data.auditLog.length : 0
});

const sanitizeForFirestoreDoc = (obj: any): any => {
  if (obj === null || typeof obj !== 'object') return obj;
  if (Array.isArray(obj)) return obj.map(sanitizeForFirestoreDoc).filter((v) => v !== undefined);
  const out: Record<string, any> = {};
  Object.keys(obj).forEach((k) => {
    if (obj[k] !== undefined) {
      out[k] = sanitizeForFirestoreDoc(obj[k]);
    }
  });
  return out;
};

const readLocalConfig = (): Configuration | null => {
  try {
    const raw = localStorage.getItem(LOCAL_KEYS.CONFIG);
    return raw ? JSON.parse(raw) : db.getConfig();
  } catch {
    return db.getConfig();
  }
};

export const buildBackupPayload = async (options: { includeMedia: boolean }): Promise<BackupPayloadData> => {
  const { includeMedia } = options;

  const rawClients = db.getClients();
  const rawAppointments = db.getAppointments();
  const rawInvoices = db.getInvoices();
  const rawProductInvoices = db.getProductInvoices();
  const rawInternalRecords = db.getInternalRecords();
  const rawAuditLog = db.getAuditLog();
  const rawConfig = readLocalConfig();

  let clients: any[] = rawClients;
  let appointments: any[] = rawAppointments;
  let config: any = rawConfig ? { ...rawConfig } : null;

  if (includeMedia) {
    clients = await Promise.all(
      rawClients.map(async (c) => {
        if (c.photoProfile && c.photoProfile.startsWith('photo_client_')) {
          try {
            const base64 = await get(c.photoProfile);
            return base64 ? { ...c, photoProfile: base64 } : c;
          } catch {
            return c;
          }
        }
        return c;
      })
    );

    appointments = await Promise.all(
      rawAppointments.map(async (a) => {
        const next = { ...a };
        if (next.photoBefore && (next.photoBefore.startsWith('photo_before_') || next.photoBefore.startsWith('photo_appt_before_'))) {
          try {
            const base64 = await get(next.photoBefore);
            if (base64) next.photoBefore = base64;
          } catch {}
        }
        if (next.photoAfter && (next.photoAfter.startsWith('photo_after_') || next.photoAfter.startsWith('photo_appt_after_'))) {
          try {
            const base64 = await get(next.photoAfter);
            if (base64) next.photoAfter = base64;
          } catch {}
        }
        return next;
      })
    );
  } else {
    clients = stripMediaBlobsDeep(rawClients);
    appointments = stripMediaBlobsDeep(rawAppointments);
    if (config) {
      config = stripMediaBlobsDeep(config);
    }
  }

  return {
    clients: sortById(clients),
    appointments: sortById(appointments),
    invoices: sortById(includeMedia ? rawInvoices : stripMediaBlobsDeep(rawInvoices)),
    productInvoices: sortById(includeMedia ? rawProductInvoices : stripMediaBlobsDeep(rawProductInvoices)),
    internalRecords: sortById(includeMedia ? rawInternalRecords : stripMediaBlobsDeep(rawInternalRecords)),
    auditLog: sortById(includeMedia ? rawAuditLog : stripMediaBlobsDeep(rawAuditLog)),
    config
  };
};

export const getCachedBackupStatus = (): BackupStatusDoc | null => {
  try {
    const raw = localStorage.getItem(LOCAL_KEYS.BACKUP_STATUS_CACHE);
    return raw ? (JSON.parse(raw) as BackupStatusDoc) : null;
  } catch {
    return null;
  }
};

const cacheBackupStatus = (status: BackupStatusDoc) => {
  try {
    localStorage.setItem(LOCAL_KEYS.BACKUP_STATUS_CACHE, JSON.stringify(status));
  } catch {}
};

export const getBackupStatus = async (): Promise<BackupStatusDoc | null> => {
  if (!isVerifiedAdminUser()) return getCachedBackupStatus();
  const snap = await getDoc(doc(fdb, STATUS_DOC_PATH[0], STATUS_DOC_PATH[1]));
  if (!snap.exists()) return null;
  const data = snap.data() as BackupStatusDoc;
  cacheBackupStatus(data);
  return data;
};

const saveBackupStatus = async (status: BackupStatusDoc): Promise<void> => {
  cacheBackupStatus(status);
  if (!isVerifiedAdminUser()) return;
  const payload = createEmptyStatus(status.updated_at);
  Object.assign(payload, status);
  payload.last_error = payload.last_error ? String(payload.last_error).slice(0, 500) : null;
  await setDoc(doc(fdb, STATUS_DOC_PATH[0], STATUS_DOC_PATH[1]), payload);
};

export const listCloudBackups = async (maxCount = 40): Promise<CloudBackupMeta[]> => {
  if (!isVerifiedAdminUser()) return [];
  const q = query(
    collection(fdb, BACKUPS_COLLECTION),
    orderBy('created_at', 'desc'),
    limit(maxCount)
  );
  const snap = await getDocs(q);
  return snap.docs.map((d) => d.data() as CloudBackupMeta);
};

const deleteBackupDocAndChunks = async (meta: CloudBackupMeta): Promise<void> => {
  // IMPORTANT: Delete chunks FIRST to honor Master Gate `exists(.../backups/{backupId})`
  for (let i = 0; i < meta.chunk_count; i++) {
    await deleteDoc(doc(fdb, BACKUPS_COLLECTION, meta.id, 'chunks', makeChunkId(i)));
  }
  await deleteDoc(doc(fdb, BACKUPS_COLLECTION, meta.id));
};

export const applyRetentionPolicy = async (): Promise<number> => {
  const all = await listCloudBackups(120);
  if (all.length <= 1) return 0;

  const sorted = [...all].sort((a, b) => b.created_at.localeCompare(a.created_at));
  const keepIds = new Set<string>();

  // Always retain the most recent snapshot overall
  keepIds.add(sorted[0].id);

  (['daily', 'weekly', 'monthly', 'manual', 'pre_restore'] as BackupTier[]).forEach((tier) => {
    const limitForTier = RETENTION_LIMITS[tier];
    let kept = 0;
    for (const item of sorted) {
      if (item.tiers?.includes(tier)) {
        keepIds.add(item.id);
        kept++;
        if (kept >= limitForTier) break;
      }
    }
  });

  const toDelete = sorted.filter((item) => !keepIds.has(item.id));
  for (const meta of toDelete) {
    try {
      await deleteBackupDocAndChunks(meta);
    } catch (e) {
      console.warn('Retention cleanup skipped for', meta.id, e);
    }
  }
  return toDelete.length;
};

const mergeStatusWithBackup = (
  base: BackupStatusDoc | null,
  backupId: string,
  nowIso: string,
  tiers: BackupTier[],
  keys: { daily: string; weekly: string; monthly: string },
  checksum: string,
  sizeBytes: number
): BackupStatusDoc => {
  const next: BackupStatusDoc = {
    ...(base || createEmptyStatus(nowIso)),
    last_backup_id: backupId,
    last_checksum: checksum,
    last_size_bytes: sizeBytes,
    last_status: 'ok',
    last_error: null,
    updated_at: nowIso
  };
  if (tiers.includes('daily')) {
    next.last_daily_key = keys.daily;
    next.last_daily_at = nowIso;
    next.last_daily_id = backupId;
  }
  if (tiers.includes('weekly')) {
    next.last_weekly_key = keys.weekly;
    next.last_weekly_at = nowIso;
    next.last_weekly_id = backupId;
  }
  if (tiers.includes('monthly')) {
    next.last_monthly_key = keys.monthly;
    next.last_monthly_at = nowIso;
    next.last_monthly_id = backupId;
  }
  if (tiers.includes('manual')) {
    next.last_manual_at = nowIso;
  }
  return next;
};

export interface CreateCloudBackupResult {
  meta: CloudBackupMeta;
  status: BackupStatusDoc;
  deduplicated: boolean;
}

export const createCloudBackup = async (params: {
  trigger: BackupTrigger;
  tiers: BackupTier[];
  existingStatus?: BackupStatusDoc | null;
}): Promise<CreateCloudBackupResult> => {
  const uid = auth.currentUser?.uid;
  if (!uid || !isVerifiedAdminUser()) {
    throw new Error('Authentification administrateur vérifiée requise pour sauvegarder sur le Cloud.');
  }

  const now = new Date();
  const nowIso = now.toISOString();
  const keys = getPeriodKeys(now);
  const currentStatus = params.existingStatus !== undefined ? params.existingStatus : await getBackupStatus();

  try {
    const data = await buildBackupPayload({ includeMedia: false });
    const canonicalJson = canonicalStringify(data);
    const sizeBytes = new TextEncoder().encode(canonicalJson).length;
    const checksum = await sha256Hex(canonicalJson);
    const counts = computeCounts(data);

    // Deduplication: if auto rotation finds identical checksum, just attach new tiers to existing doc
    if (
      params.trigger === 'auto' &&
      currentStatus?.last_checksum === checksum &&
      currentStatus?.last_backup_id
    ) {
      const existingRef = doc(fdb, BACKUPS_COLLECTION, currentStatus.last_backup_id);
      const existingSnap = await getDoc(existingRef);
      if (existingSnap.exists()) {
        const existingMeta = existingSnap.data() as CloudBackupMeta;
        const mergedTiers = Array.from(new Set([...(existingMeta.tiers || []), ...params.tiers])) as BackupTier[];
        const daily_key = params.tiers.includes('daily') ? keys.daily : existingMeta.daily_key;
        const weekly_key = params.tiers.includes('weekly') ? keys.weekly : existingMeta.weekly_key;
        const monthly_key = params.tiers.includes('monthly') ? keys.monthly : existingMeta.monthly_key;

        await updateDoc(existingRef, {
          tiers: mergedTiers,
          daily_key,
          weekly_key,
          monthly_key
        });

        const updatedMeta: CloudBackupMeta = {
          ...existingMeta,
          tiers: mergedTiers,
          daily_key,
          weekly_key,
          monthly_key
        };

        const updatedStatus = mergeStatusWithBackup(
          currentStatus,
          existingMeta.id,
          nowIso,
          params.tiers,
          keys,
          checksum,
          existingMeta.size_bytes
        );
        await saveBackupStatus(updatedStatus);
        return { meta: updatedMeta, status: updatedStatus, deduplicated: true };
      }
    }

    const chunks = chunkString(canonicalJson, CHUNK_SIZE);
    const backupId = makeBackupId(params.trigger);

    const meta: CloudBackupMeta = {
      id: backupId,
      uid,
      created_at: nowIso,
      trigger: params.trigger,
      tiers: Array.from(new Set(params.tiers)),
      daily_key: params.tiers.includes('daily') ? keys.daily : null,
      weekly_key: params.tiers.includes('weekly') ? keys.weekly : null,
      monthly_key: params.tiers.includes('monthly') ? keys.monthly : null,
      checksum,
      size_bytes: sizeBytes,
      chunk_count: chunks.length,
      schema_version: 2,
      includes_media: false,
      includes_scans: false,
      counts
    };

    // 1. Write parent doc FIRST (Master Gate requirement for chunks subcollection)
    await setDoc(doc(fdb, BACKUPS_COLLECTION, backupId), meta);

    // 2. Write immutable chunks (~600k chars each)
    for (let i = 0; i < chunks.length; i++) {
      await setDoc(doc(fdb, BACKUPS_COLLECTION, backupId, 'chunks', makeChunkId(i)), {
        index: i,
        data: chunks[i]
      });
    }

    // 3. Update status pointer (do not overwrite last_daily/weekly/monthly for pre_restore/manual)
    const updatedStatus =
      params.trigger === 'pre_restore'
        ? {
            ...(currentStatus || createEmptyStatus(nowIso)),
            last_status: 'ok' as const,
            last_error: null,
            updated_at: nowIso
          }
        : mergeStatusWithBackup(currentStatus, backupId, nowIso, meta.tiers, keys, checksum, sizeBytes);

    await saveBackupStatus(updatedStatus);

    // 4. Retention cleanup (best-effort)
    try {
      await applyRetentionPolicy();
    } catch (retErr) {
      console.warn('Retention policy warning:', retErr);
    }

    return { meta, status: updatedStatus, deduplicated: false };
  } catch (err: any) {
    const errMsg = err?.message || String(err);
    try {
      const errorStatus: BackupStatusDoc = {
        ...(currentStatus || createEmptyStatus(nowIso)),
        last_status: 'error',
        last_error: errMsg.slice(0, 500),
        updated_at: nowIso
      };
      await saveBackupStatus(errorStatus);
    } catch {}
    throw err;
  }
};

export const runStartupAutoBackupCheck = async (): Promise<{
  ran: boolean;
  deduplicated?: boolean;
  status: BackupStatusDoc | null;
}> => {
  if (!isVerifiedAdminUser()) {
    return { ran: false, status: getCachedBackupStatus() };
  }

  // 1 single read on startup
  const status = await getBackupStatus();
  const keys = getPeriodKeys(new Date());

  const dueTiers: BackupTier[] = [];
  if (!status || status.last_daily_key !== keys.daily) dueTiers.push('daily');
  if (!status || status.last_weekly_key !== keys.weekly) dueTiers.push('weekly');
  if (!status || status.last_monthly_key !== keys.monthly) dueTiers.push('monthly');

  if (dueTiers.length === 0) {
    return { ran: false, status };
  }

  const res = await createCloudBackup({
    trigger: 'auto',
    tiers: dueTiers,
    existingStatus: status
  });
  return { ran: true, deduplicated: res.deduplicated, status: res.status };
};

export const deleteCloudBackup = async (meta: CloudBackupMeta): Promise<void> => {
  if (!isVerifiedAdminUser()) throw new Error('Accès administrateur vérifié requis.');
  await deleteBackupDocAndChunks(meta);
};

export const reconstructCloudBackupPayload = async (
  meta: CloudBackupMeta
): Promise<{ rawJson: string; envelope: BackupEnvelopeV2; computedChecksum: string }> => {
  const parts: string[] = [];
  for (let i = 0; i < meta.chunk_count; i++) {
    const snap = await getDoc(doc(fdb, BACKUPS_COLLECTION, meta.id, 'chunks', makeChunkId(i)));
    if (!snap.exists()) {
      throw new Error(`Bloc manquant (${makeChunkId(i)}) dans la sauvegarde ${meta.id}.`);
    }
    const chunk = snap.data() as { index: number; data: string };
    parts.push(chunk.data);
  }
  const rawJson = parts.join('');
  const computedChecksum = await sha256Hex(rawJson);
  const data = JSON.parse(rawJson) as BackupPayloadData;

  const envelope: BackupEnvelopeV2 = {
    schema_version: 2,
    app: 'kanine',
    exported_at: meta.created_at,
    includes_media: meta.includes_media,
    includes_scans: meta.includes_scans,
    counts: meta.counts,
    checksum: meta.checksum,
    data
  };

  return { rawJson, envelope, computedChecksum };
};

export const verifyCloudBackup = async (meta: CloudBackupMeta): Promise<BackupVerificationResult> => {
  try {
    const { envelope, computedChecksum } = await reconstructCloudBackupPayload(meta);
    const matches = computedChecksum === meta.checksum;
    const warnings: string[] = [];
    if (!meta.includes_media && !meta.includes_scans) {
      warnings.push('Sauvegarde légère sans photos, scans ni gros logo base64 (le mode Fusion préserve ceux déjà présents).');
    }

    return {
      sourceLabel: `Cloud (${new Date(meta.created_at).toLocaleString('fr-FR')})`,
      format: 'v2',
      integrity: matches ? 'verified' : 'invalid_checksum',
      createdAt: meta.created_at,
      checksum: meta.checksum,
      computedChecksum,
      includesMedia: meta.includes_media,
      includesScans: meta.includes_scans,
      counts: computeCounts(envelope.data),
      warnings,
      error: matches ? undefined : 'Empreinte SHA-256 invalide : les données Cloud semblent altérées.',
      data: matches ? envelope.data : undefined
    };
  } catch (e: any) {
    return {
      sourceLabel: `Cloud (${meta.id})`,
      format: 'invalid',
      integrity: 'invalid_format',
      createdAt: meta.created_at,
      checksum: meta.checksum,
      computedChecksum: null,
      includesMedia: meta.includes_media,
      includesScans: meta.includes_scans,
      counts: meta.counts,
      warnings: [],
      error: e?.message || 'Impossible de lire cette sauvegarde Cloud.'
    };
  }
};

export const verifyLocalBackupFile = async (
  rawContent: string,
  fileName: string
): Promise<BackupVerificationResult> => {
  try {
    if (!rawContent || !rawContent.trim()) {
      throw new Error('Le fichier est vide.');
    }
    const parsed = JSON.parse(rawContent.trim());

    // Format v2 envelope
    if (parsed && parsed.schema_version === 2 && parsed.data && typeof parsed.data === 'object') {
      const dataObj = parsed.data as BackupPayloadData;
      const normalizedData: BackupPayloadData = {
        clients: Array.isArray(dataObj.clients) ? dataObj.clients : [],
        appointments: Array.isArray(dataObj.appointments) ? dataObj.appointments : [],
        invoices: Array.isArray(dataObj.invoices) ? dataObj.invoices : [],
        productInvoices: Array.isArray(dataObj.productInvoices) ? dataObj.productInvoices : [],
        internalRecords: Array.isArray(dataObj.internalRecords) ? dataObj.internalRecords : [],
        auditLog: Array.isArray(dataObj.auditLog) ? dataObj.auditLog : [],
        config: dataObj.config || null
      };

      const computedChecksum = await sha256Hex(canonicalStringify(dataObj));
      const declaredChecksum = typeof parsed.checksum === 'string' ? parsed.checksum : null;
      const matches = Boolean(declaredChecksum && declaredChecksum === computedChecksum);

      const warnings: string[] = [];
      if (!parsed.includes_media && !parsed.includes_scans) {
        warnings.push('Sauvegarde légère sans photos, scans ni gros logo base64 (le mode Fusion préserve ceux déjà présents).');
      }

      return {
        sourceLabel: fileName,
        format: 'v2',
        integrity: matches ? 'verified' : 'invalid_checksum',
        createdAt: parsed.exported_at || null,
        checksum: declaredChecksum,
        computedChecksum,
        includesMedia: Boolean(parsed.includes_media),
        includesScans: Boolean(parsed.includes_scans),
        counts: computeCounts(normalizedData),
        warnings,
        error: matches
          ? undefined
          : 'Empreinte SHA-256 invalide : le fichier a été modifié ou corrompu. Restauration bloquée.',
        data: matches ? normalizedData : undefined
      };
    }

    // Legacy v1 flat format
    if (parsed && Array.isArray(parsed.clients)) {
      const normalizedData: BackupPayloadData = {
        clients: parsed.clients,
        appointments: Array.isArray(parsed.appointments) ? parsed.appointments : [],
        invoices: Array.isArray(parsed.invoices) ? parsed.invoices : [],
        productInvoices: Array.isArray(parsed.productInvoices) ? parsed.productInvoices : [],
        internalRecords: Array.isArray(parsed.internalRecords) ? parsed.internalRecords : [],
        auditLog: Array.isArray(parsed.auditLog) ? parsed.auditLog : [],
        config: parsed.config || null
      };
      const hasMedia = parsed.type === 'full';
      return {
        sourceLabel: fileName,
        format: 'v1',
        integrity: 'legacy_v1',
        createdAt: parsed.timestamp || null,
        checksum: null,
        computedChecksum: null,
        includesMedia: hasMedia,
        includesScans: hasMedia,
        counts: computeCounts(normalizedData),
        warnings: [
          'Format historique v1 (sans signature SHA-256). Vérifiez les compteurs avant de restaurer.',
          ...(!hasMedia
            ? ['Archive sans médias/photos : le mode Fusion préservera les éléments déjà enregistrés.']
            : [])
        ],
        data: normalizedData
      };
    }

    return {
      sourceLabel: fileName,
      format: 'invalid',
      integrity: 'invalid_format',
      createdAt: null,
      checksum: null,
      computedChecksum: null,
      includesMedia: false,
      includesScans: false,
      counts: { clients: 0, appointments: 0, invoices: 0, productInvoices: 0, internalRecords: 0, auditLog: 0 },
      warnings: [],
      error: 'Format de fichier non reconnu (ni v2 Ka\'nine ni export historique v1).'
    };
  } catch (e: any) {
    return {
      sourceLabel: fileName,
      format: 'invalid',
      integrity: 'invalid_format',
      createdAt: null,
      checksum: null,
      computedChecksum: null,
      includesMedia: false,
      includesScans: false,
      counts: { clients: 0, appointments: 0, invoices: 0, productInvoices: 0, internalRecords: 0, auditLog: 0 },
      warnings: [],
      error: `JSON invalide : ${e?.message || 'erreur de lecture'}`
    };
  }
};

const triggerJsonDownload = async (json: string, filename: string): Promise<boolean> => {
  const blob = new Blob([json], { type: 'application/json' });
  if ('showSaveFilePicker' in window) {
    try {
      const handle = await (window as any).showSaveFilePicker({
        suggestedName: filename,
        types: [{ description: 'Fichier JSON', accept: { 'application/json': ['.json'] } }]
      });
      const writable = await handle.createWritable();
      await writable.write(blob);
      await writable.close();
      return true;
    } catch (err: any) {
      if (err?.name === 'AbortError') return false;
    }
  }

  const url = window.URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  setTimeout(() => {
    document.body.removeChild(link);
    window.URL.revokeObjectURL(url);
  }, 1000);
  return true;
};

export const exportLocalBackupV2 = async (mode: 'light' | 'full'): Promise<{
  downloaded: boolean;
  status: BackupStatusDoc | null;
}> => {
  const includeMedia = mode === 'full';
  const data = await buildBackupPayload({ includeMedia });
  const canonicalJson = canonicalStringify(data);
  const checksum = await sha256Hex(canonicalJson);
  const nowIso = new Date().toISOString();

  const envelope: BackupEnvelopeV2 = {
    schema_version: 2,
    app: 'kanine',
    exported_at: nowIso,
    includes_media: includeMedia,
    includes_scans: includeMedia,
    counts: computeCounts(data),
    checksum,
    data
  };

  const day = nowIso.split('T')[0];
  const filename =
    mode === 'full'
      ? `kanine_export_complet_v2_${day}.json`
      : `kanine_export_leger_v2_${day}.json`;

  const downloaded = await triggerJsonDownload(JSON.stringify(envelope, null, 2), filename);
  if (!downloaded) {
    return { downloaded: false, status: getCachedBackupStatus() };
  }

  let nextStatus: BackupStatusDoc | null = getCachedBackupStatus();
  try {
    const remote = await getBackupStatus();
    nextStatus = {
      ...(remote || createEmptyStatus(nowIso)),
      last_local_export_at: nowIso,
      updated_at: nowIso
    };
    await saveBackupStatus(nextStatus);
  } catch (e) {
    console.warn('Could not update last_local_export_at remotely:', e);
  }

  return { downloaded: true, status: nextStatus };
};

export const downloadCloudBackupV2 = async (meta: CloudBackupMeta): Promise<boolean> => {
  const { envelope } = await reconstructCloudBackupPayload(meta);
  const day = (meta.created_at || new Date().toISOString()).split('T')[0];
  return triggerJsonDownload(JSON.stringify(envelope, null, 2), `kanine_cloud_${day}_${meta.id}.json`);
};

const commitFirestoreBatches = async (
  operations: Array<{ type: 'set'; ref: any; data: any } | { type: 'delete'; ref: any }>
) => {
  const MAX_BATCH = 400;
  for (let i = 0; i < operations.length; i += MAX_BATCH) {
    const batch = writeBatch(fdb);
    const slice = operations.slice(i, i + MAX_BATCH);
    slice.forEach((op) => {
      if (op.type === 'set') batch.set(op.ref, op.data);
      else batch.delete(op.ref);
    });
    await batch.commit();
  }
};

export const restoreFromVerification = async (
  result: BackupVerificationResult,
  mode: RestoreMode,
  onLog: (msg: string) => void
): Promise<boolean> => {
  if (!result.data) {
    throw new Error('Aucune donnée restaurable dans cette sauvegarde.');
  }
  if (result.integrity === 'invalid_checksum' || result.integrity === 'invalid_format') {
    throw new Error('Restauration bloquée : intégrité invalide.');
  }

  const uid = auth.currentUser?.uid;
  if (!uid || !isVerifiedAdminUser()) {
    throw new Error('Authentification administrateur vérifiée requise pour restaurer.');
  }

  // 1. Mandatory pre_restore safety backup
  onLog('[1/4] Création de la sauvegarde de sécurité pre_restore...');
  try {
    const safety = await createCloudBackup({
      trigger: 'pre_restore',
      tiers: ['pre_restore']
    });
    onLog(`[OK] Sauvegarde de sécurité créée (${safety.meta.id}).`);
  } catch (e: any) {
    const msg = `Échec de la sauvegarde de sécurité pre_restore : ${e?.message || e}. Restauration annulée.`;
    onLog(`[ERREUR] ${msg}`);
    throw new Error(msg);
  }

  // 2. Prepare records (preserving local media in merge mode)
  onLog(`[2/4] Préparation des données (mode : ${mode === 'merge' ? 'Fusion / Mise à jour' : 'Remplacement complet'})...`);
  const nowIso = new Date().toISOString();

  const existingClients = new Map(db.getClients().map((c) => [c.id, c]));
  const existingAppts = new Map(db.getAppointments().map((a) => [a.id, a]));
  const existingConfig = readLocalConfig();

  const preparedClients = await Promise.all(
    (result.data.clients || []).map(async (c: any) => {
      const next = { ...c };
      if (next.photoProfile && typeof next.photoProfile === 'string' && next.photoProfile.startsWith('data:image/')) {
        const key = `photo_client_${next.id}`;
        await set(key, next.photoProfile);
        next.photoProfile = key;
      } else if (mode === 'merge' && !next.photoProfile && existingClients.get(next.id)?.photoProfile) {
        next.photoProfile = existingClients.get(next.id)!.photoProfile;
      }
      return next;
    })
  );

  const preparedAppts = await Promise.all(
    (result.data.appointments || []).map(async (a: any) => {
      const next = { ...a };
      if (next.photoBefore && typeof next.photoBefore === 'string' && next.photoBefore.startsWith('data:image/')) {
        const key = `photo_before_${next.id}`;
        await set(key, next.photoBefore);
        next.photoBefore = key;
      } else if (mode === 'merge' && !next.photoBefore && existingAppts.get(next.id)?.photoBefore) {
        next.photoBefore = existingAppts.get(next.id)!.photoBefore;
      }
      if (next.photoAfter && typeof next.photoAfter === 'string' && next.photoAfter.startsWith('data:image/')) {
        const key = `photo_after_${next.id}`;
        await set(key, next.photoAfter);
        next.photoAfter = key;
      } else if (mode === 'merge' && !next.photoAfter && existingAppts.get(next.id)?.photoAfter) {
        next.photoAfter = existingAppts.get(next.id)!.photoAfter;
      }
      return next;
    })
  );

  const preparedInvoices = result.data.invoices || [];
  const preparedProductInvoices = result.data.productInvoices || [];
  const preparedInternalRecords = result.data.internalRecords || [];
  const preparedAuditLog = result.data.auditLog || [];

  let preparedConfig: Configuration | null = result.data.config ? { ...result.data.config } : null;
  if (mode === 'merge') {
    if (preparedConfig && !preparedConfig.logo && existingConfig?.logo) {
      preparedConfig.logo = existingConfig.logo;
    } else if (!preparedConfig && existingConfig) {
      preparedConfig = { ...existingConfig };
    }
  }

  // 3. Persist to Firestore
  onLog('[3/4] Écriture sécurisée vers Firestore...');
  const collectionsToSync: Array<{ name: string; items: any[]; localKey: string }> = [
    { name: 'clients', items: preparedClients, localKey: LOCAL_KEYS.CLIENTS },
    { name: 'appointments', items: preparedAppts, localKey: LOCAL_KEYS.APPOINTMENTS },
    { name: 'invoices', items: preparedInvoices, localKey: LOCAL_KEYS.INVOICES },
    { name: 'productInvoices', items: preparedProductInvoices, localKey: LOCAL_KEYS.PRODUCT_INVOICES },
    { name: 'internalRecords', items: preparedInternalRecords, localKey: LOCAL_KEYS.INTERNAL_RECORDS }
  ];

  for (const colInfo of collectionsToSync) {
    const ops: Array<{ type: 'set'; ref: any; data: any } | { type: 'delete'; ref: any }> = [];
    const incomingIds = new Set(colInfo.items.map((it) => String(it.id)));

    if (mode === 'replace') {
      const existingSnap = await getDocs(collection(fdb, `users/${uid}/${colInfo.name}`));
      existingSnap.docs.forEach((d) => {
        if (!incomingIds.has(d.id)) {
          ops.push({ type: 'delete', ref: d.ref });
        }
      });
    }

    colInfo.items.forEach((item) => {
      if (!item?.id) return;
      ops.push({
        type: 'set',
        ref: doc(fdb, `users/${uid}/${colInfo.name}`, String(item.id)),
        data: sanitizeForFirestoreDoc({ ...item, uid, updatedAt: nowIso })
      });
    });

    if (ops.length > 0) {
      await commitFirestoreBatches(ops);
    }

    // Update local cache
    if (mode === 'replace') {
      localStorage.setItem(colInfo.localKey, JSON.stringify(colInfo.items));
    } else {
      const existingRaw = localStorage.getItem(colInfo.localKey);
      const existingList: any[] = existingRaw ? JSON.parse(existingRaw) : [];
      const map = new Map<string, any>(existingList.map((it) => [String(it.id), it]));
      colInfo.items.forEach((it) => map.set(String(it.id), it));
      localStorage.setItem(colInfo.localKey, JSON.stringify(Array.from(map.values())));
    }

    onLog(`[OK] Collection ${colInfo.name} synchronisée (${colInfo.items.length} entrées).`);
  }

  // Audit log (local)
  if (mode === 'replace') {
    localStorage.setItem(LOCAL_KEYS.AUDIT, JSON.stringify(preparedAuditLog));
  } else if (preparedAuditLog.length > 0) {
    const existingAudit = db.getAuditLog();
    const map = new Map<string, any>(existingAudit.map((a: any) => [String(a.id), a]));
    preparedAuditLog.forEach((a: any) => map.set(String(a.id), a));
    localStorage.setItem(
      LOCAL_KEYS.AUDIT,
      JSON.stringify(
        Array.from(map.values())
          .sort((a, b) => String(b.timestamp || '').localeCompare(String(a.timestamp || '')))
          .slice(0, 100)
      )
    );
  }
  onLog(`[OK] Journal d'activité restauré (${preparedAuditLog.length} entrées).`);

  // Config
  if (preparedConfig) {
    localStorage.setItem(LOCAL_KEYS.CONFIG, JSON.stringify(preparedConfig));
    await setDoc(
      doc(fdb, 'users', uid),
      sanitizeForFirestoreDoc({
        uid,
        email: auth.currentUser?.email,
        config: preparedConfig,
        lastSync: nowIso
      }),
      { merge: true }
    );
    onLog('[OK] Configuration restaurée.');
  }

  // 4. Sync shared objective totals with Chat-Hôtel
  onLog('[4/4] Synchronisation des totaux partagés (Ka\'nine + Chat-Hôtel)...');
  await db.syncKanineRevenueTotals(true);
  onLog('[OK] Restauration terminée avec succès.');

  return true;
};

export const computeBackupAlert = (
  status: BackupStatusDoc | null,
  thresholdHours: 24 | 48 | 72 = 48
): BackupAlertSummary => {
  const nowMs = Date.now();
  const candidates = [
    status?.last_daily_at,
    status?.last_weekly_at,
    status?.last_monthly_at,
    status?.last_manual_at
  ].filter((x): x is string => Boolean(x));

  const lastCloudAt = candidates.length
    ? candidates.sort((a, b) => b.localeCompare(a))[0]
    : null;
  const lastLocalExportAt = status?.last_local_export_at || null;

  const reasons: string[] = [];
  let severity: 'ok' | 'warning' | 'error' = 'ok';

  if (status?.last_status === 'error') {
    severity = 'error';
    reasons.push(
      status.last_error
        ? `La dernière sauvegarde Cloud a échoué : ${status.last_error}`
        : 'La dernière sauvegarde Cloud a échoué.'
    );
  }

  if (!lastCloudAt) {
    if (severity !== 'error') severity = 'warning';
    reasons.push('Aucune sauvegarde Cloud enregistrée pour le moment.');
  } else {
    const ageHours = (nowMs - new Date(lastCloudAt).getTime()) / (1000 * 60 * 60);
    if (ageHours > thresholdHours) {
      if (severity !== 'error') severity = 'warning';
      reasons.push(`Dernière sauvegarde Cloud trop ancienne (> ${thresholdHours}h).`);
    }
  }

  if (!lastLocalExportAt) {
    if (severity !== 'error') severity = 'warning';
    reasons.push('Aucun export JSON local téléchargé (recommandé tous les 30 jours).');
  } else {
    const ageDays = (nowMs - new Date(lastLocalExportAt).getTime()) / (1000 * 60 * 60 * 24);
    if (ageDays > 30) {
      if (severity !== 'error') severity = 'warning';
      reasons.push('Dernier export JSON local vieux de plus de 30 jours.');
    }
  }

  return { severity, reasons, lastCloudAt, lastLocalExportAt };
};
