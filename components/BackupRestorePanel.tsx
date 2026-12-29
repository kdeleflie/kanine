import React, { useRef, useState } from 'react';
import {
  ShieldCheck,
  AlertTriangle,
  AlertCircle,
  CloudUpload,
  Download,
  FileArchive,
  FileCheck2,
  History,
  ChevronDown,
  ChevronUp,
  Trash2,
  RefreshCw,
  CheckCircle2,
  X,
  HardDrive,
  CalendarDays,
  CalendarRange,
  Calendar,
  Terminal,
  Loader2,
  DatabaseBackup
} from 'lucide-react';
import {
  BackupStatusDoc,
  BackupTier,
  BackupVerificationResult,
  CloudBackupMeta,
  RestoreMode
} from '../types';
import {
  computeBackupAlert,
  createCloudBackup,
  deleteCloudBackup,
  downloadCloudBackupV2,
  exportLocalBackupV2,
  formatBytes,
  listCloudBackups,
  restoreFromVerification,
  verifyCloudBackup,
  verifyLocalBackupFile
} from '../services/cloudBackup';
import { ConfirmModal } from './ConfirmModal';

interface BackupRestorePanelProps {
  status: BackupStatusDoc | null;
  thresholdHours: 24 | 48 | 72;
  onStatusChange: (next: BackupStatusDoc | null) => void;
  onThresholdChange: (hours: 24 | 48 | 72) => void;
  onRestoreComplete?: () => void;
}

const formatShortDate = (iso: string | null | undefined): string => {
  if (!iso) return 'Jamais';
  const d = new Date(iso);
  if (isNaN(d.getTime())) return '—';
  return d.toLocaleDateString('fr-FR', {
    day: '2-digit',
    month: '2-digit',
    year: '2-digit',
    hour: '2-digit',
    minute: '2-digit'
  });
};

const TIER_BADGES: Record<BackupTier, { label: string; cls: string }> = {
  daily: { label: 'J', cls: 'bg-blue-100 text-blue-700 border-blue-200' },
  weekly: { label: 'H', cls: 'bg-violet-100 text-violet-700 border-violet-200' },
  monthly: { label: 'M', cls: 'bg-sky-100 text-sky-700 border-sky-200' },
  manual: { label: 'Manuel', cls: 'bg-slate-100 text-slate-700 border-slate-200' },
  pre_restore: { label: 'Sécurité', cls: 'bg-amber-100 text-amber-800 border-amber-200' }
};

export const BackupRestorePanel: React.FC<BackupRestorePanelProps> = ({
  status,
  thresholdHours,
  onStatusChange,
  onThresholdChange,
  onRestoreComplete
}) => {
  const fileInputRef = useRef<HTMLInputElement>(null);

  const [isBackingUp, setIsBackingUp] = useState(false);
  const [isExportingLight, setIsExportingLight] = useState(false);
  const [isExportingFull, setIsExportingFull] = useState(false);
  const [actionFeedback, setActionFeedback] = useState<{ type: 'ok' | 'error'; text: string } | null>(null);

  // History (loaded strictly on demand — NO permanent onSnapshot)
  const [historyOpen, setHistoryOpen] = useState(false);
  const [historyLoading, setHistoryLoading] = useState(false);
  const [historyItems, setHistoryItems] = useState<CloudBackupMeta[] | null>(null);
  const [busyBackupId, setBusyBackupId] = useState<string | null>(null);

  // Confirm delete modal
  const [pendingDelete, setPendingDelete] = useState<CloudBackupMeta | null>(null);

  // Verification / Restore Preview Modal
  const [previewResult, setPreviewResult] = useState<BackupVerificationResult | null>(null);
  const [restoreMode, setRestoreMode] = useState<RestoreMode>('merge');
  const [isRestoring, setIsRestoring] = useState(false);
  const [restoreLogs, setRestoreLogs] = useState<string[]>([]);
  const [restoreDone, setRestoreDone] = useState(false);

  const alertSummary = computeBackupAlert(status, thresholdHours);

  const nowMs = Date.now();
  const isFresh = (iso: string | null | undefined, maxHours: number): boolean => {
    if (!iso) return false;
    const ms = new Date(iso).getTime();
    if (isNaN(ms)) return false;
    return (nowMs - ms) / (1000 * 60 * 60) <= maxHours;
  };

  const loadHistory = async () => {
    setHistoryLoading(true);
    try {
      const list = await listCloudBackups(40);
      setHistoryItems(list);
    } catch (e: any) {
      setActionFeedback({ type: 'error', text: `Erreur chargement historique : ${e?.message || e}` });
    } finally {
      setHistoryLoading(false);
    }
  };

  const handleToggleHistory = () => {
    const next = !historyOpen;
    setHistoryOpen(next);
    if (next && historyItems === null) {
      void loadHistory();
    }
  };

  const handleManualCloudBackup = async () => {
    setIsBackingUp(true);
    setActionFeedback(null);
    try {
      const res = await createCloudBackup({
        trigger: 'manual',
        tiers: ['manual'],
        existingStatus: status
      });
      onStatusChange(res.status);
      setActionFeedback({
        type: 'ok',
        text: `Sauvegarde Cloud créée (${formatBytes(res.meta.size_bytes)}, ${res.meta.chunk_count} bloc${res.meta.chunk_count > 1 ? 's' : ''}).`
      });
      if (historyOpen) void loadHistory();
    } catch (e: any) {
      setActionFeedback({
        type: 'error',
        text: `Échec sauvegarde Cloud : ${e?.message || e}`
      });
    } finally {
      setIsBackingUp(false);
    }
  };

  const handleLocalExport = async (mode: 'light' | 'full') => {
    if (mode === 'light') setIsExportingLight(true);
    else setIsExportingFull(true);
    setActionFeedback(null);
    try {
      const res = await exportLocalBackupV2(mode);
      if (res.downloaded) {
        if (res.status) onStatusChange(res.status);
        setActionFeedback({
          type: 'ok',
          text:
            mode === 'full'
              ? 'Export complet JSON v2 (avec médias) téléchargé.'
              : 'Export léger JSON v2 téléchargé.'
        });
      }
    } catch (e: any) {
      setActionFeedback({
        type: 'error',
        text: `Erreur export JSON : ${e?.message || e}`
      });
    } finally {
      setIsExportingLight(false);
      setIsExportingFull(false);
    }
  };

  const handleFileSelected = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;

    const reader = new FileReader();
    reader.onload = async (evt) => {
      const content = String(evt.target?.result || '');
      const result = await verifyLocalBackupFile(content, file.name);
      setRestoreMode('merge');
      setRestoreLogs([]);
      setRestoreDone(false);
      setPreviewResult(result);
    };
    reader.onerror = () => {
      setActionFeedback({ type: 'error', text: 'Impossible de lire le fichier sélectionné.' });
    };
    reader.readAsText(file);
  };

  const handleVerifyCloudItem = async (meta: CloudBackupMeta) => {
    setBusyBackupId(meta.id);
    setActionFeedback(null);
    try {
      const result = await verifyCloudBackup(meta);
      setRestoreMode('merge');
      setRestoreLogs([]);
      setRestoreDone(false);
      setPreviewResult(result);
    } catch (e: any) {
      setActionFeedback({ type: 'error', text: `Erreur vérification : ${e?.message || e}` });
    } finally {
      setBusyBackupId(null);
    }
  };

  const handleDownloadCloudItem = async (meta: CloudBackupMeta) => {
    setBusyBackupId(meta.id);
    try {
      const ok = await downloadCloudBackupV2(meta);
      if (ok) {
        setActionFeedback({ type: 'ok', text: `Archive ${meta.id} téléchargée.` });
      }
    } catch (e: any) {
      setActionFeedback({ type: 'error', text: `Erreur téléchargement : ${e?.message || e}` });
    } finally {
      setBusyBackupId(null);
    }
  };

  const handleDeleteCloudItem = async () => {
    if (!pendingDelete) return;
    const target = pendingDelete;
    setPendingDelete(null);
    setBusyBackupId(target.id);
    try {
      await deleteCloudBackup(target);
      setActionFeedback({ type: 'ok', text: `Sauvegarde ${target.id} supprimée.` });
      await loadHistory();
    } catch (e: any) {
      setActionFeedback({ type: 'error', text: `Erreur suppression : ${e?.message || e}` });
    } finally {
      setBusyBackupId(null);
    }
  };

  const handleExecuteRestore = async () => {
    if (!previewResult || !previewResult.data) return;
    setIsRestoring(true);
    setRestoreLogs([]);
    setRestoreDone(false);
    try {
      await restoreFromVerification(previewResult, restoreMode, (msg) => {
        setRestoreLogs((prev) => [...prev, msg]);
      });
      setRestoreDone(true);
      setActionFeedback({
        type: 'ok',
        text: 'Restauration terminée avec succès et sauvegarde de sécurité créée.'
      });
      if (historyOpen) void loadHistory();
      if (onRestoreComplete) onRestoreComplete();
    } catch (e: any) {
      setRestoreLogs((prev) => [...prev, `[ERREUR] ${e?.message || e}`]);
    } finally {
      setIsRestoring(false);
    }
  };

  const statusCards = [
    {
      label: 'Journalière',
      icon: CalendarDays,
      at: status?.last_daily_at,
      keyLabel: status?.last_daily_key || null,
      ok: isFresh(status?.last_daily_at, thresholdHours)
    },
    {
      label: 'Hebdo',
      icon: CalendarRange,
      at: status?.last_weekly_at,
      keyLabel: status?.last_weekly_key || null,
      ok: isFresh(status?.last_weekly_at, 24 * 8)
    },
    {
      label: 'Mensuelle',
      icon: Calendar,
      at: status?.last_monthly_at,
      keyLabel: status?.last_monthly_key || null,
      ok: isFresh(status?.last_monthly_at, 24 * 35)
    },
    {
      label: 'Export local JSON',
      icon: HardDrive,
      at: status?.last_local_export_at,
      keyLabel: status?.last_local_export_at ? 'v2 SHA-256' : null,
      ok: isFresh(status?.last_local_export_at, 24 * 30)
    }
  ];

  const bannerClasses =
    alertSummary.severity === 'error'
      ? 'bg-rose-50 border-rose-200 text-rose-900'
      : alertSummary.severity === 'warning'
        ? 'bg-amber-50 border-amber-200 text-amber-900'
        : 'bg-emerald-50 border-emerald-200 text-emerald-900';

  return (
    <div className="bg-white p-4 rounded-xl border border-blue-100/80 shadow-xs space-y-4">
      {/* Header */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2.5">
          <div className="p-2 rounded-xl bg-gradient-to-br from-blue-600 to-sky-500 text-white shadow-xs">
            <DatabaseBackup size={16} />
          </div>
          <div>
            <h3 className="text-xs font-black text-slate-900 uppercase">
              Sauvegarde &amp; Restauration
            </h3>
            <p className="text-[11px] text-slate-500">
              Rotation Cloud automatique v2 (SHA-256, blocs 600 Ko) et export local sécurisé
            </p>
          </div>
        </div>

        {/* Alert Threshold Selector */}
        <div className="flex items-center gap-2 text-[11px]">
          <span className="font-semibold text-slate-500">Seuil d'alerte :</span>
          <div className="flex bg-slate-100 p-0.5 rounded-lg border border-slate-200">
            {([24, 48, 72] as const).map((h) => (
              <button
                key={h}
                type="button"
                onClick={() => onThresholdChange(h)}
                className={`px-2.5 py-1 rounded-md text-[10px] font-bold transition-all tabular-nums ${
                  thresholdHours === h
                    ? 'bg-white text-blue-700 shadow-xs border border-blue-100'
                    : 'text-slate-500 hover:text-slate-800'
                }`}
              >
                {h}h
              </button>
            ))}
          </div>
        </div>
      </div>

      {/* Alert Banner */}
      <div className={`px-3 py-2.5 rounded-xl border flex items-start gap-2.5 text-xs ${bannerClasses}`}>
        {alertSummary.severity === 'error' ? (
          <AlertCircle size={16} className="text-rose-600 shrink-0 mt-0.5" />
        ) : alertSummary.severity === 'warning' ? (
          <AlertTriangle size={16} className="text-amber-600 shrink-0 mt-0.5" />
        ) : (
          <ShieldCheck size={16} className="text-emerald-600 shrink-0 mt-0.5" />
        )}
        <div className="min-w-0">
          {alertSummary.severity === 'ok' ? (
            <p className="font-semibold">
              Vos sauvegardes Cloud et votre export local JSON sont à jour.
            </p>
          ) : (
            <ul className="space-y-0.5 font-semibold">
              {alertSummary.reasons.map((r, i) => (
                <li key={i}>{r}</li>
              ))}
            </ul>
          )}
        </div>
      </div>

      {/* 4 Status Cards */}
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-2.5">
        {statusCards.map((card) => {
          const Icon = card.icon;
          return (
            <div
              key={card.label}
              className="p-3 rounded-xl border border-slate-100 bg-slate-50/70 flex flex-col gap-1"
            >
              <div className="flex items-center justify-between gap-2">
                <span className="inline-flex items-center gap-1.5 text-[11px] font-bold text-slate-700">
                  <Icon size={13} className="text-blue-600 shrink-0" />
                  {card.label}
                </span>
                <span
                  className={`w-2.5 h-2.5 rounded-full shrink-0 ${
                    card.ok ? 'bg-emerald-500' : 'bg-amber-500'
                  }`}
                  title={card.ok ? 'À jour' : 'À vérifier'}
                />
              </div>
              <p className="text-xs font-bold text-slate-900 tabular-nums mt-0.5">
                {formatShortDate(card.at)}
              </p>
              <p className="text-[10px] text-slate-400 font-medium truncate">
                {card.keyLabel || (card.ok ? 'OK' : 'En attente')}
              </p>
            </div>
          );
        })}
      </div>

      {/* Action Feedback */}
      {actionFeedback && (
        <div
          className={`px-3 py-2 rounded-lg border text-xs font-semibold flex items-center justify-between gap-2 ${
            actionFeedback.type === 'ok'
              ? 'bg-emerald-50 border-emerald-200 text-emerald-800'
              : 'bg-rose-50 border-rose-200 text-rose-800'
          }`}
        >
          <span className="inline-flex items-center gap-1.5">
            {actionFeedback.type === 'ok' ? <CheckCircle2 size={14} /> : <AlertCircle size={14} />}
            {actionFeedback.text}
          </span>
          <button
            type="button"
            onClick={() => setActionFeedback(null)}
            className="p-0.5 hover:bg-black/5 rounded"
          >
            <X size={13} />
          </button>
        </div>
      )}

      {/* Action Buttons */}
      <input
        ref={fileInputRef}
        type="file"
        accept=".json,application/json"
        className="hidden"
        onChange={handleFileSelected}
      />
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-2">
        <button
          type="button"
          onClick={handleManualCloudBackup}
          disabled={isBackingUp}
          className="px-3 py-2.5 rounded-xl bg-blue-600 hover:bg-blue-700 disabled:bg-slate-300 text-white text-[11px] font-bold flex items-center justify-center gap-1.5 transition-all shadow-xs"
        >
          {isBackingUp ? <Loader2 size={14} className="animate-spin" /> : <CloudUpload size={14} />}
          Sauvegarder maintenant (Cloud)
        </button>

        <button
          type="button"
          onClick={() => handleLocalExport('light')}
          disabled={isExportingLight}
          className="px-3 py-2.5 rounded-xl bg-slate-900 hover:bg-slate-800 disabled:bg-slate-300 text-white text-[11px] font-bold flex items-center justify-center gap-1.5 transition-all"
        >
          {isExportingLight ? <Loader2 size={14} className="animate-spin" /> : <Download size={14} />}
          Exporter données (JSON léger)
        </button>

        <button
          type="button"
          onClick={() => handleLocalExport('full')}
          disabled={isExportingFull}
          className="px-3 py-2.5 rounded-xl bg-white hover:bg-blue-50 border border-blue-200 text-blue-700 text-[11px] font-bold flex items-center justify-center gap-1.5 transition-all"
        >
          {isExportingFull ? <Loader2 size={14} className="animate-spin" /> : <FileArchive size={14} />}
          Export complet (avec scans &amp; médias)
        </button>

        <button
          type="button"
          onClick={() => fileInputRef.current?.click()}
          className="px-3 py-2.5 rounded-xl bg-amber-50 hover:bg-amber-100 border border-amber-200 text-amber-800 text-[11px] font-bold flex items-center justify-center gap-1.5 transition-all"
        >
          <FileCheck2 size={14} />
          Sélectionner &amp; vérifier un fichier
        </button>
      </div>

      {/* Collapsible Cloud History (Loaded strictly on demand) */}
      <div className="border border-slate-200/80 rounded-xl overflow-hidden">
        <button
          type="button"
          onClick={handleToggleHistory}
          className="w-full px-3.5 py-2.5 bg-slate-50 hover:bg-slate-100/80 flex items-center justify-between gap-2 text-xs font-bold text-slate-800 transition-colors"
        >
          <span className="inline-flex items-center gap-2">
            <History size={14} className="text-blue-600" />
            Historique des sauvegardes Cloud
            {historyItems && (
              <span className="text-[10px] font-bold text-slate-500 bg-white border border-slate-200 px-1.5 py-0.5 rounded-md tabular-nums">
                {historyItems.length}
              </span>
            )}
          </span>
          <span className="inline-flex items-center gap-1.5 text-[10px] text-slate-500 font-semibold">
            {historyOpen ? 'Masquer' : 'Afficher (à la demande)'}
            {historyOpen ? <ChevronUp size={14} /> : <ChevronDown size={14} />}
          </span>
        </button>

        {historyOpen && (
          <div className="p-3 bg-white border-t border-slate-100 space-y-2">
            <div className="flex items-center justify-between gap-2">
              <p className="text-[10px] text-slate-500">
                Rétention automatique : 7 J · 4 H · 12 M · 5 Manuelles · 3 Sécurité
              </p>
              <button
                type="button"
                onClick={loadHistory}
                disabled={historyLoading}
                className="px-2 py-1 rounded-lg bg-slate-100 hover:bg-blue-50 text-slate-600 hover:text-blue-700 text-[10px] font-bold inline-flex items-center gap-1"
              >
                <RefreshCw size={11} className={historyLoading ? 'animate-spin' : ''} />
                Actualiser
              </button>
            </div>

            {historyLoading ? (
              <div className="py-6 text-center text-xs text-slate-400 flex items-center justify-center gap-2">
                <Loader2 size={14} className="animate-spin text-blue-500" />
                Chargement de l'historique...
              </div>
            ) : !historyItems || historyItems.length === 0 ? (
              <div className="py-6 text-center text-xs text-slate-400 italic">
                Aucune sauvegarde Cloud trouvée.
              </div>
            ) : (
              <div className="space-y-1.5 max-h-[340px] overflow-y-auto pr-1">
                {historyItems.map((meta) => {
                  const isBusy = busyBackupId === meta.id;
                  return (
                    <div
                      key={meta.id}
                      className="p-2.5 rounded-xl border border-slate-100 hover:border-blue-200 bg-slate-50/50 hover:bg-blue-50/20 flex flex-col lg:flex-row lg:items-center justify-between gap-2 transition-colors"
                    >
                      <div className="min-w-0 space-y-1">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span className="text-xs font-bold text-slate-900 tabular-nums">
                            {formatShortDate(meta.created_at)}
                          </span>
                          {(meta.tiers || []).map((tier) => {
                            const badge = TIER_BADGES[tier] || { label: tier, cls: 'bg-slate-100 text-slate-600 border-slate-200' };
                            return (
                              <span
                                key={tier}
                                className={`text-[10px] font-bold px-1.5 py-0.5 rounded border ${badge.cls}`}
                              >
                                {badge.label}
                              </span>
                            );
                          })}
                          <span className="text-[10px] font-semibold text-slate-500 tabular-nums">
                            {formatBytes(meta.size_bytes)} · {meta.chunk_count} bloc{meta.chunk_count > 1 ? 's' : ''}
                          </span>
                        </div>
                        <div className="flex flex-wrap items-center gap-x-2.5 gap-y-0.5 text-[10px] text-slate-500 tabular-nums">
                          <span>Clients : <strong className="text-slate-700">{meta.counts?.clients ?? 0}</strong></span>
                          <span>RDV : <strong className="text-slate-700">{meta.counts?.appointments ?? 0}</strong></span>
                          <span>Fact. : <strong className="text-slate-700">{meta.counts?.invoices ?? 0}</strong></span>
                          <span>Bout. : <strong className="text-slate-700">{meta.counts?.productInvoices ?? 0}</strong></span>
                          <span>Suivis : <strong className="text-slate-700">{meta.counts?.internalRecords ?? 0}</strong></span>
                          <span>Activité : <strong className="text-slate-700">{meta.counts?.auditLog ?? 0}</strong></span>
                        </div>
                      </div>

                      <div className="flex items-center gap-1.5 shrink-0">
                        <button
                          type="button"
                          disabled={isBusy}
                          onClick={() => handleVerifyCloudItem(meta)}
                          className="px-2.5 py-1.5 rounded-lg bg-blue-600 hover:bg-blue-700 disabled:bg-slate-300 text-white text-[10px] font-bold inline-flex items-center gap-1"
                        >
                          {isBusy ? <Loader2 size={11} className="animate-spin" /> : <FileCheck2 size={11} />}
                          Vérifier / Restaurer
                        </button>
                        <button
                          type="button"
                          disabled={isBusy}
                          onClick={() => handleDownloadCloudItem(meta)}
                          className="p-1.5 rounded-lg bg-white border border-slate-200 hover:border-blue-300 text-slate-600 hover:text-blue-700"
                          title="Télécharger en JSON v2"
                        >
                          <Download size={13} />
                        </button>
                        <button
                          type="button"
                          disabled={isBusy}
                          onClick={() => setPendingDelete(meta)}
                          className="p-1.5 rounded-lg bg-white border border-slate-200 hover:border-rose-300 text-rose-500 hover:bg-rose-50"
                          title="Supprimer cette sauvegarde"
                        >
                          <Trash2 size={13} />
                        </button>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        )}
      </div>

      {/* Verification & Restore Preview Modal */}
      {previewResult && (
        <div className="fixed inset-0 z-50 bg-slate-950/60 backdrop-blur-xs flex items-center justify-center p-4">
          <div className="bg-white rounded-2xl border border-slate-200 shadow-2xl max-w-2xl w-full max-h-[90vh] flex flex-col overflow-hidden">
            {/* Modal Header */}
            <div className="px-5 py-3.5 border-b border-slate-100 flex items-center justify-between gap-3">
              <div className="min-w-0">
                <h4 className="font-serif text-lg text-slate-900 leading-tight">
                  Vérification de sauvegarde
                </h4>
                <p className="text-[11px] text-slate-500 truncate">{previewResult.sourceLabel}</p>
              </div>
              <button
                type="button"
                disabled={isRestoring}
                onClick={() => setPreviewResult(null)}
                className="p-1.5 rounded-lg hover:bg-slate-100 text-slate-500 disabled:opacity-40"
              >
                <X size={16} />
              </button>
            </div>

            {/* Modal Body */}
            <div className="p-5 overflow-y-auto space-y-4">
              {/* Integrity Banner */}
              <div
                className={`p-3 rounded-xl border flex items-start gap-2.5 text-xs ${
                  previewResult.integrity === 'verified'
                    ? 'bg-emerald-50 border-emerald-200 text-emerald-900'
                    : previewResult.integrity === 'legacy_v1'
                      ? 'bg-amber-50 border-amber-200 text-amber-900'
                      : 'bg-rose-50 border-rose-200 text-rose-900'
                }`}
              >
                {previewResult.integrity === 'verified' ? (
                  <ShieldCheck size={18} className="text-emerald-600 shrink-0 mt-0.5" />
                ) : previewResult.integrity === 'legacy_v1' ? (
                  <AlertTriangle size={18} className="text-amber-600 shrink-0 mt-0.5" />
                ) : (
                  <AlertCircle size={18} className="text-rose-600 shrink-0 mt-0.5" />
                )}
                <div className="space-y-1 min-w-0">
                  <p className="font-bold">
                    {previewResult.integrity === 'verified'
                      ? 'Intégrité SHA-256 vérifiée (format v2)'
                      : previewResult.integrity === 'legacy_v1'
                        ? 'Format historique v1 (non signé)'
                        : 'Empreinte invalide — restauration bloquée'}
                  </p>
                  {previewResult.checksum && (
                    <p className="text-[10px] font-mono opacity-80 break-all">
                      SHA-256 : {previewResult.checksum}
                    </p>
                  )}
                  {previewResult.error && <p className="font-semibold">{previewResult.error}</p>}
                </div>
              </div>

              {/* Exact Counts */}
              <div>
                <p className="text-[10px] font-bold uppercase text-slate-500 mb-2">
                  Contenu détecté
                </p>
                <div className="grid grid-cols-2 sm:grid-cols-3 gap-2">
                  {[
                    { label: 'Clients', val: previewResult.counts.clients },
                    { label: 'Rendez-vous', val: previewResult.counts.appointments },
                    { label: 'Factures services', val: previewResult.counts.invoices },
                    { label: 'Factures boutique', val: previewResult.counts.productInvoices },
                    { label: 'Suivis internes', val: previewResult.counts.internalRecords },
                    { label: "Journal d'activité", val: previewResult.counts.auditLog }
                  ].map((row) => (
                    <div
                      key={row.label}
                      className="px-3 py-2 rounded-xl bg-slate-50 border border-slate-100 flex items-center justify-between text-xs"
                    >
                      <span className="text-slate-600">{row.label}</span>
                      <span className="font-bold text-slate-900 tabular-nums">{row.val}</span>
                    </div>
                  ))}
                </div>
              </div>

              {/* Warnings */}
              {previewResult.warnings.length > 0 && (
                <div className="p-3 rounded-xl bg-amber-50/70 border border-amber-200 text-amber-900 text-xs space-y-1">
                  {previewResult.warnings.map((w, i) => (
                    <p key={i} className="flex items-start gap-1.5">
                      <AlertTriangle size={13} className="text-amber-600 shrink-0 mt-0.5" />
                      <span>{w}</span>
                    </p>
                  ))}
                </div>
              )}

              {/* Restore Mode Selector */}
              {(previewResult.integrity === 'verified' || previewResult.integrity === 'legacy_v1') && !restoreDone && (
                <div className="space-y-2">
                  <p className="text-[10px] font-bold uppercase text-slate-500">Mode de restauration</p>
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                    <button
                      type="button"
                      onClick={() => setRestoreMode('merge')}
                      className={`p-3 rounded-xl border text-left transition-all ${
                        restoreMode === 'merge'
                          ? 'bg-blue-50 border-blue-400 ring-1 ring-blue-400'
                          : 'bg-white border-slate-200 hover:border-blue-200'
                      }`}
                    >
                      <p className="text-xs font-bold text-slate-900">
                        Fusion / Mise à jour <span className="text-blue-600">(recommandé)</span>
                      </p>
                      <p className="text-[10px] text-slate-500 mt-0.5">
                        Préserve les photos, scans et gros logo base64 existants si absents de la sauvegarde.
                      </p>
                    </button>

                    <button
                      type="button"
                      onClick={() => setRestoreMode('replace')}
                      className={`p-3 rounded-xl border text-left transition-all ${
                        restoreMode === 'replace'
                          ? 'bg-rose-50 border-rose-400 ring-1 ring-rose-400'
                          : 'bg-white border-slate-200 hover:border-rose-200'
                      }`}
                    >
                      <p className="text-xs font-bold text-slate-900">Remplacement complet</p>
                      <p className="text-[10px] text-slate-500 mt-0.5">
                        Supprime les documents absents de cette sauvegarde. Une copie pre_restore est créée avant.
                      </p>
                    </button>
                  </div>
                </div>
              )}

              {/* Live Execution Log */}
              {restoreLogs.length > 0 && (
                <div className="bg-slate-900 rounded-xl p-3 border border-slate-800 space-y-1.5">
                  <div className="flex items-center gap-1.5 text-sky-400 text-[10px] font-bold uppercase">
                    <Terminal size={12} /> Journal d'exécution
                  </div>
                  <div className="max-h-36 overflow-y-auto space-y-1 font-mono text-[10px] tabular-nums">
                    {restoreLogs.map((line, i) => (
                      <div
                        key={i}
                        className={
                          line.includes('[ERREUR]')
                            ? 'text-rose-400'
                            : line.includes('[OK]')
                              ? 'text-emerald-400'
                              : 'text-slate-300'
                        }
                      >
                        {line}
                      </div>
                    ))}
                  </div>
                </div>
              )}
            </div>

            {/* Modal Footer */}
            <div className="px-5 py-3.5 border-t border-slate-100 bg-slate-50 flex flex-wrap items-center justify-between gap-2">
              <button
                type="button"
                disabled={isRestoring}
                onClick={() => setPreviewResult(null)}
                className="px-4 py-2 rounded-xl bg-white border border-slate-200 hover:bg-slate-100 text-slate-700 text-xs font-bold disabled:opacity-50"
              >
                Fermer (test seul)
              </button>

              {!restoreDone && (previewResult.integrity === 'verified' || previewResult.integrity === 'legacy_v1') && (
                <button
                  type="button"
                  disabled={isRestoring}
                  onClick={handleExecuteRestore}
                  className={`px-4 py-2 rounded-xl text-white text-xs font-bold inline-flex items-center gap-1.5 transition-all disabled:bg-slate-300 ${
                    restoreMode === 'replace'
                      ? 'bg-rose-600 hover:bg-rose-700'
                      : 'bg-blue-600 hover:bg-blue-700'
                  }`}
                >
                  {isRestoring ? <Loader2 size={14} className="animate-spin" /> : <ShieldCheck size={14} />}
                  {isRestoring ? 'Restauration en cours...' : 'Restaurer maintenant'}
                </button>
              )}

              {restoreDone && (
                <button
                  type="button"
                  onClick={() => window.location.reload()}
                  className="px-4 py-2 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-bold inline-flex items-center gap-1.5"
                >
                  <CheckCircle2 size={14} /> Recharger l'application
                </button>
              )}
            </div>
          </div>
        </div>
      )}

      {/* Delete Backup Confirmation Modal */}
      <ConfirmModal
        isOpen={Boolean(pendingDelete)}
        title="Supprimer la sauvegarde"
        message={
          pendingDelete
            ? `Supprimer définitivement la sauvegarde Cloud du ${formatShortDate(pendingDelete.created_at)} (${pendingDelete.chunk_count} bloc${pendingDelete.chunk_count > 1 ? 's' : ''}) ?`
            : ''
        }
        onConfirm={handleDeleteCloudItem}
        onCancel={() => setPendingDelete(null)}
      />
    </div>
  );
};

export default BackupRestorePanel;
