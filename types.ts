
export interface Client {
  id: string;
  name: string;
  species: string;
  breed: string;
  coatType: string;
  birthDate: string;
  sex: 'M' | 'F';
  weight: number;
  ownerName: string;
  phone: string;
  email: string;
  address: string;
  particularities: string[];
  notes: string;
  photoProfile?: string;
  createdAt: string;
  isProfessional?: boolean;
}

export interface Appointment {
  id: string;
  date: string;
  time: string;
  clientId: string;
  clientName: string;
  petName: string;
  services: string[];
  notes: string;
  duration: number; // in minutes
  status: 'pending' | 'completed' | 'cancelled' | 'invoiced' | 'blocked';
  isBlocked?: boolean;
  photoBefore?: string; // Base64
  photoAfter?: string; // Base64
}

export interface InvoiceItem {
  description: string;
  amount: number;
}

export interface Invoice {
  id: string;
  number: string;
  date: string;
  clientId: string;
  petName: string;
  ownerName: string;
  amount: number;
  paymentMethod: 'Espèces' | 'Carte' | 'Chèque' | 'Virement';
  appointmentId: string;
  notes?: string;
  items?: InvoiceItem[];
  dueDate?: string;
  isProfessional?: boolean;
}

export interface Product {
  id: string;
  name: string;
  price: number;
}

export interface ProductInvoiceItem {
  productId: string;
  name: string;
  quantity: number;
  price: number;
}

export interface ProductInvoice {
  id: string;
  number: string;
  date: string;
  clientId: string;
  clientName: string;
  ownerName: string;
  amount: number;
  paymentMethod: 'Espèces' | 'Carte' | 'Chèque' | 'Virement';
  notes?: string;
  items: ProductInvoiceItem[];
}

export type BackupType = 'full' | 'partial' | 'photos';

export interface BackupSchedule {
  enabled: boolean;
  frequency: number; // in hours
  lastBackup?: string;
}

export interface AutoBackupConfig {
  enabled: boolean;
  schedules: {
    full: BackupSchedule;
    partial: BackupSchedule;
    photos: BackupSchedule;
  };
}

export interface Configuration {
  species: string[];
  breeds: Record<string, string[]>;
  particularities: string[];
  services: string[];
  coatTypes: string[];
  products: Product[];
  siret?: string;
  companyName?: string;
  ownerName?: string;
  address?: string;
  phone?: string;
  email?: string;
  logo?: string;
  autoBackup?: AutoBackupConfig;
  hiddenMenuShortcut?: string;
  backupAlertThresholdHours?: 24 | 48 | 72;
}

export interface InternalRecord {
  id: string;
  clientId: string;
  date: string;
  comment: string;
  amount: number;
}

export interface AnnualObjectiveConfig {
  amount: number;
  monthlyPct: number[]; // 12 values summing to 100
  warningPct: number; // Alert threshold % of prorated target-to-date (e.g. 85)
  updatedAt?: string;
}

export interface SharedSiteRevenues {
  kanine?: Record<string, number[]>; // year string -> 12 monthly totals (€)
  chatHotel?: Record<string, number[]>; // year string -> 12 monthly totals (€)
}

export interface SharedRevenueGoalDoc {
  uid: string;
  annualTargets?: Record<string, AnnualObjectiveConfig>;
  sites?: SharedSiteRevenues;
  updatedAt?: string;
}

export interface SharedHiddenRevenueDoc {
  uid: string;
  sites?: SharedSiteRevenues;
  updatedAt?: string;
}

export type BackupTier = 'daily' | 'weekly' | 'monthly' | 'manual' | 'pre_restore';
export type BackupTrigger = 'auto' | 'manual' | 'pre_restore';
export type RestoreMode = 'merge' | 'replace';

export interface BackupCounts {
  clients: number;
  appointments: number;
  invoices: number;
  productInvoices: number;
  internalRecords: number;
  auditLog: number;
}

export interface BackupPayloadData {
  clients: Client[];
  appointments: Appointment[];
  invoices: Invoice[];
  productInvoices: ProductInvoice[];
  internalRecords: InternalRecord[];
  auditLog: any[];
  config: Configuration | null;
}

export interface BackupEnvelopeV2 {
  schema_version: 2;
  app: string;
  exported_at: string;
  includes_media: boolean;
  includes_scans: boolean;
  counts: BackupCounts;
  checksum: string;
  data: BackupPayloadData;
}

export interface BackupStatusDoc {
  last_daily_key: string | null;
  last_daily_at: string | null;
  last_daily_id: string | null;
  last_weekly_key: string | null;
  last_weekly_at: string | null;
  last_weekly_id: string | null;
  last_monthly_key: string | null;
  last_monthly_at: string | null;
  last_monthly_id: string | null;
  last_manual_at: string | null;
  last_local_export_at: string | null;
  last_backup_id: string | null;
  last_checksum: string | null;
  last_size_bytes: number;
  last_status: 'ok' | 'error';
  last_error: string | null;
  updated_at: string;
}

export interface CloudBackupMeta {
  id: string;
  uid: string;
  created_at: string;
  trigger: BackupTrigger;
  tiers: BackupTier[];
  daily_key: string | null;
  weekly_key: string | null;
  monthly_key: string | null;
  checksum: string;
  size_bytes: number;
  chunk_count: number;
  schema_version: 2;
  includes_media: boolean;
  includes_scans: boolean;
  counts: BackupCounts;
}

export interface BackupAlertSummary {
  severity: 'ok' | 'warning' | 'error';
  reasons: string[];
  lastCloudAt: string | null;
  lastLocalExportAt: string | null;
}

export interface BackupVerificationResult {
  sourceLabel: string;
  format: 'v2' | 'v1' | 'invalid';
  integrity: 'verified' | 'legacy_v1' | 'invalid_checksum' | 'invalid_format';
  createdAt: string | null;
  checksum: string | null;
  computedChecksum: string | null;
  includesMedia: boolean;
  includesScans: boolean;
  counts: BackupCounts;
  warnings: string[];
  error?: string;
  data?: BackupPayloadData;
}


