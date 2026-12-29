import React, { useEffect, useMemo, useState } from 'react';
import {
  Target,
  Settings2,
  AlertTriangle,
  CheckCircle2,
  TrendingUp,
  TrendingDown,
  Save,
  X,
  RefreshCw,
  Eye,
  EyeOff,
  BarChart3,
  Activity
} from 'lucide-react';
import {
  ResponsiveContainer,
  ComposedChart,
  Area,
  Line,
  Bar,
  XAxis,
  YAxis,
  CartesianGrid,
  Tooltip,
  ReferenceLine
} from 'recharts';
import { db, computeMonthlyTotalsByYear } from '../services/database';
import {
  AnnualObjectiveConfig,
  SharedRevenueGoalDoc,
  SharedHiddenRevenueDoc,
  Invoice,
  InternalRecord
} from '../types';

const MONTHS_SHORT = ['Jan', 'Fév', 'Mar', 'Avr', 'Mai', 'Juin', 'Juil', 'Aoû', 'Sep', 'Oct', 'Nov', 'Déc'];
const MONTHS_FULL = ['Janvier', 'Février', 'Mars', 'Avril', 'Mai', 'Juin', 'Juillet', 'Août', 'Septembre', 'Octobre', 'Novembre', 'Décembre'];

const EQUAL_MONTHLY_PCT = [8.33, 8.33, 8.33, 8.33, 8.33, 8.33, 8.33, 8.33, 8.33, 8.33, 8.33, 8.37];
const SEASONAL_SUMMER_PCT = [5, 5, 7, 8, 9, 10, 14, 15, 9, 6, 5, 7];

const DEFAULT_CONFIG: AnnualObjectiveConfig = {
  amount: 0,
  monthlyPct: [...EQUAL_MONTHLY_PCT],
  warningPct: 85
};

const formatEuro = (val: number, decimals = 0): string => {
  return `${val.toLocaleString('fr-FR', {
    minimumFractionDigits: decimals,
    maximumFractionDigits: decimals
  })} €`;
};

const normalizeMonthlyArray = (arr?: number[]): number[] => {
  const base = Array(12).fill(0);
  if (!Array.isArray(arr)) return base;
  for (let i = 0; i < 12; i++) {
    base[i] = Math.round((Number(arr[i]) || 0) * 100) / 100;
  }
  return base;
};

interface SharedObjectiveCardProps {
  selectedYear: number;
  invoices: Invoice[];
  productInvoices: any[];
  syncTrigger?: number;
  showHiddenUnlocked?: boolean;
  onHideHidden?: () => void;
  variant?: 'dashboard' | 'settings';
}

export const SharedObjectiveCard: React.FC<SharedObjectiveCardProps> = ({
  selectedYear,
  invoices,
  productInvoices,
  syncTrigger,
  showHiddenUnlocked = false,
  onHideHidden,
  variant = 'dashboard'
}) => {
  const [sharedGoal, setSharedGoal] = useState<SharedRevenueGoalDoc | null>(() => db.getSharedGoal());
  const [sharedHiddenGoal, setSharedHiddenGoal] = useState<SharedHiddenRevenueDoc | null>(() =>
    showHiddenUnlocked ? db.getSharedHiddenGoal() : null
  );
  const [chartMode, setChartMode] = useState<'cumulative' | 'monthly'>('cumulative');
  const [includeHiddenView, setIncludeHiddenView] = useState<boolean>(false);
  const [isConfigOpen, setIsConfigOpen] = useState<boolean>(variant === 'settings');
  const [configYear, setConfigYear] = useState<number>(selectedYear);
  const [isSaving, setIsSaving] = useState(false);
  const [isSyncing, setIsSyncing] = useState(false);
  const [saveMessage, setSaveMessage] = useState<string | null>(null);

  // When hidden mode is locked again, immediately switch back to official-only view
  useEffect(() => {
    if (!showHiddenUnlocked) {
      setIncludeHiddenView(false);
      setSharedHiddenGoal(null);
    } else {
      setSharedHiddenGoal(db.getSharedHiddenGoal());
    }
  }, [showHiddenUnlocked]);

  // Subscribe to real-time updates from Firestore (Chat-Hôtel pushes & config changes)
  useEffect(() => {
    const unsub = db.subscribeSharedGoals(
      (officialDoc) => setSharedGoal(officialDoc),
      showHiddenUnlocked ? (hiddenDoc) => setSharedHiddenGoal(hiddenDoc) : undefined
    );
    return () => unsub();
  }, [showHiddenUnlocked, syncTrigger]);

  useEffect(() => {
    if (variant === 'dashboard') {
      setConfigYear(selectedYear);
    }
  }, [selectedYear, variant]);

  const activeConfig: AnnualObjectiveConfig = useMemo(() => {
    const saved = sharedGoal?.annualTargets?.[String(selectedYear)];
    if (!saved) return DEFAULT_CONFIG;
    return {
      amount: Number(saved.amount) || 0,
      monthlyPct:
        Array.isArray(saved.monthlyPct) && saved.monthlyPct.length === 12
          ? saved.monthlyPct.map((v) => Number(v) || 0)
          : [...EQUAL_MONTHLY_PCT],
      warningPct: Math.min(100, Math.max(10, Number(saved.warningPct) || 85)),
      updatedAt: saved.updatedAt
    };
  }, [sharedGoal, selectedYear]);

  // Draft state for config editor
  const [draftAmount, setDraftAmount] = useState<string>('0');
  const [draftWarningPct, setDraftWarningPct] = useState<string>('85');
  const [draftMonthlyPct, setDraftMonthlyPct] = useState<string[]>(EQUAL_MONTHLY_PCT.map(String));

  useEffect(() => {
    const targetCfg = sharedGoal?.annualTargets?.[String(configYear)] || DEFAULT_CONFIG;
    setDraftAmount(String(targetCfg.amount || 0));
    setDraftWarningPct(String(targetCfg.warningPct || 85));
    const pcts =
      Array.isArray(targetCfg.monthlyPct) && targetCfg.monthlyPct.length === 12
        ? targetCfg.monthlyPct
        : EQUAL_MONTHLY_PCT;
    setDraftMonthlyPct(pcts.map((v) => String(Math.round((Number(v) || 0) * 100) / 100)));
  }, [configYear, sharedGoal, isConfigOpen]);

  const draftPctSum = useMemo(() => {
    return Math.round(draftMonthlyPct.reduce((acc, v) => acc + (parseFloat(v.replace(',', '.')) || 0), 0) * 100) / 100;
  }, [draftMonthlyPct]);

  const isSumValid = Math.abs(draftPctSum - 100) < 0.05;

  const handleSaveConfig = async () => {
    if (!isSumValid) return;
    setIsSaving(true);
    setSaveMessage(null);
    try {
      const parsedAmount = Math.max(0, parseFloat(draftAmount.replace(',', '.')) || 0);
      const parsedWarning = Math.min(100, Math.max(10, parseInt(draftWarningPct, 10) || 85));
      const parsedMonthly = draftMonthlyPct.map((v) => Math.max(0, parseFloat(v.replace(',', '.')) || 0));

      const ok = await db.saveSharedGoalConfig(configYear, {
        amount: parsedAmount,
        monthlyPct: parsedMonthly,
        warningPct: parsedWarning
      });

      if (ok) {
        setSharedGoal(db.getSharedGoal());
        setSaveMessage(`Objectifs ${configYear} enregistrés et partagés`);
        setTimeout(() => setSaveMessage(null), 3500);
        if (variant === 'dashboard') {
          setIsConfigOpen(false);
        }
      }
    } finally {
      setIsSaving(false);
    }
  };

  const handleForceSync = async () => {
    setIsSyncing(true);
    try {
      await db.syncKanineRevenueTotals(true);
      setSharedGoal(db.getSharedGoal());
      if (showHiddenUnlocked) {
        setSharedHiddenGoal(db.getSharedHiddenGoal());
      }
    } finally {
      setIsSyncing(false);
    }
  };

  // Compute Ka'nine official monthly totals live from current state
  const kanineOfficialMonthly = useMemo(() => {
    const byYear = computeMonthlyTotalsByYear([...invoices, ...productInvoices]);
    return normalizeMonthlyArray(byYear[String(selectedYear)]);
  }, [invoices, productInvoices, selectedYear]);

  // Compute Ka'nine hidden monthly totals ONLY when hidden mode is unlocked & active
  const kanineHiddenMonthly = useMemo(() => {
    if (!showHiddenUnlocked || !includeHiddenView) return Array(12).fill(0);
    const records: InternalRecord[] = db.getInternalRecords();
    const byYear = computeMonthlyTotalsByYear(records);
    return normalizeMonthlyArray(byYear[String(selectedYear)]);
  }, [showHiddenUnlocked, includeHiddenView, selectedYear, syncTrigger]);

  // Chat-Hôtel official monthly totals from shared Firestore document
  const chatHotelOfficialMonthly = useMemo(() => {
    return normalizeMonthlyArray(sharedGoal?.sites?.chatHotel?.[String(selectedYear)]);
  }, [sharedGoal, selectedYear]);

  // Chat-Hôtel hidden monthly totals ONLY when hidden mode is unlocked & active
  const chatHotelHiddenMonthly = useMemo(() => {
    if (!showHiddenUnlocked || !includeHiddenView) return Array(12).fill(0);
    return normalizeMonthlyArray(sharedHiddenGoal?.sites?.chatHotel?.[String(selectedYear)]);
  }, [sharedHiddenGoal, showHiddenUnlocked, includeHiddenView, selectedYear]);

  const hasChatHotelOfficialData = Boolean(sharedGoal?.sites?.chatHotel);
  const hasChatHotelHiddenData = Boolean(sharedHiddenGoal?.sites?.chatHotel);

  const now = new Date();
  const currentYear = now.getFullYear();
  const currentMonth = now.getMonth();
  const dayOfMonth = now.getDate();
  const daysInCurrentMonth = new Date(currentYear, currentMonth + 1, 0).getDate();

  const isGlobalHiddenMode = showHiddenUnlocked && includeHiddenView;

  // Build monthly & cumulative chart data + KPIs
  const analytics = useMemo(() => {
    const annualTarget = activeConfig.amount;
    const warningPct = activeConfig.warningPct;

    let cumTarget = 0;
    let cumKanineOff = 0;
    let cumChatOff = 0;
    let cumKanineHid = 0;
    let cumChatHid = 0;

    let expectedToDate = 0;
    let realizedOfficialToDate = 0;
    let realizedHiddenToDate = 0;

    const points = MONTHS_SHORT.map((label, mIdx) => {
      const pct = activeConfig.monthlyPct[mIdx] || 0;
      const monthTarget = Math.round(((annualTarget * pct) / 100) * 100) / 100;
      cumTarget += monthTarget;

      const kOff = kanineOfficialMonthly[mIdx] || 0;
      const cOff = chatHotelOfficialMonthly[mIdx] || 0;
      const kHid = kanineHiddenMonthly[mIdx] || 0;
      const cHid = chatHotelHiddenMonthly[mIdx] || 0;

      cumKanineOff += kOff;
      cumChatOff += cOff;
      cumKanineHid += kHid;
      cumChatHid += cHid;

      const isFutureMonth = selectedYear > currentYear || (selectedYear === currentYear && mIdx > currentMonth);

      if (selectedYear < currentYear) {
        expectedToDate += monthTarget;
        realizedOfficialToDate += kOff + cOff;
        realizedHiddenToDate += kHid + cHid;
      } else if (selectedYear === currentYear) {
        if (mIdx < currentMonth) {
          expectedToDate += monthTarget;
          realizedOfficialToDate += kOff + cOff;
          realizedHiddenToDate += kHid + cHid;
        } else if (mIdx === currentMonth) {
          expectedToDate += monthTarget * (dayOfMonth / daysInCurrentMonth);
          realizedOfficialToDate += kOff + cOff;
          realizedHiddenToDate += kHid + cHid;
        }
      }

      const monthOfficialTotal = Math.round((kOff + cOff) * 100) / 100;
      const monthHiddenTotal = Math.round((kHid + cHid) * 100) / 100;
      const cumOfficial = Math.round((cumKanineOff + cumChatOff) * 100) / 100;
      const cumHidden = Math.round((cumKanineHid + cumChatHid) * 100) / 100;
      const cumCombined = Math.round((cumOfficial + cumHidden) * 100) / 100;

      return {
        name: label,
        fullName: MONTHS_FULL[mIdx],
        pct,
        monthTarget: Math.round(monthTarget * 100) / 100,
        cumTarget: Math.round(cumTarget * 100) / 100,
        kanineOfficial: Math.round(kOff * 100) / 100,
        chatHotelOfficial: Math.round(cOff * 100) / 100,
        monthHidden: monthHiddenTotal,
        monthOfficial: monthOfficialTotal,
        monthCombined: Math.round((monthOfficialTotal + monthHiddenTotal) * 100) / 100,
        cumOfficial: isFutureMonth ? null : cumOfficial,
        cumCombined: isFutureMonth ? null : cumCombined,
        cumKanineOff: isFutureMonth ? null : Math.round(cumKanineOff * 100) / 100,
        cumChatOff: isFutureMonth ? null : Math.round(cumChatOff * 100) / 100,
        cumKanineHid: isFutureMonth ? null : Math.round(cumKanineHid * 100) / 100,
        cumChatHid: isFutureMonth ? null : Math.round(cumChatHid * 100) / 100
      };
    });

    const totalKanineOff = Math.round(cumKanineOff * 100) / 100;
    const totalChatOff = Math.round(cumChatOff * 100) / 100;
    const totalKanineHid = Math.round(cumKanineHid * 100) / 100;
    const totalChatHid = Math.round(cumChatHid * 100) / 100;

    const displayedToDate = isGlobalHiddenMode
      ? realizedOfficialToDate + realizedHiddenToDate
      : realizedOfficialToDate;
    const roundedExpected = Math.round(expectedToDate * 100) / 100;
    const variance = Math.round((displayedToDate - roundedExpected) * 100) / 100;
    const pacingPct = roundedExpected > 0 ? (displayedToDate / roundedExpected) * 100 : 0;
    const annualPct = annualTarget > 0 ? (displayedToDate / annualTarget) * 100 : 0;
    const remaining = Math.max(0, annualTarget - displayedToDate);

    let status: 'unset' | 'goal_reached' | 'on_track' | 'near' | 'alert' = 'on_track';
    if (annualTarget <= 0) {
      status = 'unset';
    } else if (displayedToDate >= annualTarget) {
      status = 'goal_reached';
    } else if (selectedYear > currentYear) {
      status = 'on_track';
    } else if (displayedToDate >= roundedExpected) {
      status = 'on_track';
    } else if (pacingPct >= warningPct) {
      status = 'near';
    } else {
      status = 'alert';
    }

    return {
      points,
      annualTarget,
      warningPct,
      expectedToDate: roundedExpected,
      displayedToDate: Math.round(displayedToDate * 100) / 100,
      variance,
      pacingPct,
      annualPct,
      remaining,
      status,
      totalKanineOff,
      totalChatOff,
      totalKanineHid,
      totalChatHid,
      totalCombined: Math.round((totalKanineOff + totalChatOff + totalKanineHid + totalChatHid) * 100) / 100
    };
  }, [
    activeConfig,
    kanineOfficialMonthly,
    chatHotelOfficialMonthly,
    kanineHiddenMonthly,
    chatHotelHiddenMonthly,
    selectedYear,
    currentYear,
    currentMonth,
    dayOfMonth,
    daysInCurrentMonth,
    isGlobalHiddenMode
  ]);

  const configYears = useMemo(() => {
    const years = new Set<number>([currentYear - 1, currentYear, currentYear + 1, selectedYear]);
    if (sharedGoal?.annualTargets) {
      Object.keys(sharedGoal.annualTargets).forEach((y) => {
        const n = parseInt(y, 10);
        if (!isNaN(n)) years.add(n);
      });
    }
    return Array.from(years).sort((a, b) => b - a);
  }, [currentYear, selectedYear, sharedGoal]);

  const renderConfigPanel = () => {
    const parsedDraftAmount = Math.max(0, parseFloat(draftAmount.replace(',', '.')) || 0);

    return (
      <div
        className={`rounded-xl border p-3.5 space-y-3 ${
          isGlobalHiddenMode
            ? 'bg-slate-800/80 border-slate-700 text-slate-100'
            : 'bg-blue-50/50 border-blue-100 text-slate-800'
        }`}
      >
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <Settings2 size={15} className={isGlobalHiddenMode ? 'text-sky-400' : 'text-blue-600'} />
            <span className="text-xs font-bold">Paramétrage des objectifs partagés</span>
            <select
              value={configYear}
              onChange={(e) => setConfigYear(parseInt(e.target.value, 10))}
              className={`text-xs font-bold px-2 py-1 rounded-lg border outline-none tabular-nums ${
                isGlobalHiddenMode
                  ? 'bg-slate-900 border-slate-700 text-white'
                  : 'bg-white border-blue-200 text-blue-900'
              }`}
            >
              {configYears.map((y) => (
                <option key={y} value={y}>
                  {y}
                </option>
              ))}
            </select>
          </div>

          <div className="flex flex-wrap items-center gap-1.5">
            <button
              type="button"
              onClick={() => setDraftMonthlyPct(EQUAL_MONTHLY_PCT.map(String))}
              className={`px-2.5 py-1 rounded-lg text-[10px] font-bold border transition-colors ${
                isGlobalHiddenMode
                  ? 'bg-slate-900 border-slate-700 text-slate-300 hover:text-white'
                  : 'bg-white border-blue-200 text-blue-700 hover:bg-blue-100/70'
              }`}
            >
              Répartir égal
            </button>
            <button
              type="button"
              onClick={() => setDraftMonthlyPct(SEASONAL_SUMMER_PCT.map(String))}
              className={`px-2.5 py-1 rounded-lg text-[10px] font-bold border transition-colors ${
                isGlobalHiddenMode
                  ? 'bg-slate-900 border-slate-700 text-slate-300 hover:text-white'
                  : 'bg-white border-violet-200 text-violet-700 hover:bg-violet-50'
              }`}
            >
              Saisonnalité été
            </button>
            {variant === 'dashboard' && (
              <button
                type="button"
                onClick={() => setIsConfigOpen(false)}
                className="p-1 rounded-lg hover:bg-black/10 transition-colors"
                title="Fermer"
              >
                <X size={14} />
              </button>
            )}
          </div>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-2.5">
          <div>
            <label className={`block text-[10px] font-bold uppercase tracking-wide mb-1 ${isGlobalHiddenMode ? 'text-slate-400' : 'text-slate-500'}`}>
              Objectif annuel commun (€)
            </label>
            <input
              type="number"
              min="0"
              step="100"
              value={draftAmount}
              onChange={(e) => setDraftAmount(e.target.value)}
              className={`w-full px-3 py-1.5 rounded-lg border text-sm font-bold tabular-nums outline-none focus:ring-2 focus:ring-blue-500 ${
                isGlobalHiddenMode
                  ? 'bg-slate-900 border-slate-700 text-white'
                  : 'bg-white border-slate-200 text-slate-900'
              }`}
              placeholder="Ex: 80000"
            />
          </div>

          <div>
            <label className={`block text-[10px] font-bold uppercase tracking-wide mb-1 ${isGlobalHiddenMode ? 'text-slate-400' : 'text-slate-500'}`}>
              Seuil d'alerte (% attendu à date)
            </label>
            <input
              type="number"
              min="10"
              max="100"
              step="1"
              value={draftWarningPct}
              onChange={(e) => setDraftWarningPct(e.target.value)}
              className={`w-full px-3 py-1.5 rounded-lg border text-sm font-bold tabular-nums outline-none focus:ring-2 focus:ring-blue-500 ${
                isGlobalHiddenMode
                  ? 'bg-slate-900 border-slate-700 text-white'
                  : 'bg-white border-slate-200 text-slate-900'
              }`}
              placeholder="85"
            />
          </div>

          <div className="flex items-end">
            <div
              className={`w-full px-3 py-1.5 rounded-lg border text-xs font-bold flex items-center justify-between tabular-nums ${
                isSumValid
                  ? isGlobalHiddenMode
                    ? 'bg-sky-900/30 border-sky-700/60 text-sky-300'
                    : 'bg-sky-50 border-sky-200 text-sky-700'
                  : 'bg-rose-50 border-rose-200 text-rose-700'
              }`}
            >
              <span>Total répartition</span>
              <span>{draftPctSum.toFixed(2)} %</span>
            </div>
          </div>
        </div>

        <div className="grid grid-cols-3 sm:grid-cols-4 md:grid-cols-6 gap-2">
          {MONTHS_SHORT.map((m, idx) => {
            const pctVal = parseFloat(draftMonthlyPct[idx]?.replace(',', '.')) || 0;
            const monthEuro = (parsedDraftAmount * pctVal) / 100;
            return (
              <div
                key={m}
                className={`p-2 rounded-lg border ${
                  isGlobalHiddenMode ? 'bg-slate-900/70 border-slate-700' : 'bg-white border-blue-100'
                }`}
              >
                <div className="flex items-center justify-between mb-1">
                  <span className={`text-[10px] font-bold uppercase ${isGlobalHiddenMode ? 'text-slate-300' : 'text-slate-600'}`}>
                    {m}
                  </span>
                  <span className="text-[10px] text-slate-400 font-semibold">%</span>
                </div>
                <input
                  type="number"
                  min="0"
                  max="100"
                  step="0.1"
                  value={draftMonthlyPct[idx]}
                  onChange={(e) => {
                    const next = [...draftMonthlyPct];
                    next[idx] = e.target.value;
                    setDraftMonthlyPct(next);
                  }}
                  className={`w-full text-xs font-bold tabular-nums px-1.5 py-1 rounded border outline-none focus:ring-1 focus:ring-blue-500 ${
                    isGlobalHiddenMode
                      ? 'bg-slate-800 border-slate-600 text-white'
                      : 'bg-slate-50 border-slate-200 text-slate-900'
                  }`}
                />
                <p className={`text-[10px] tabular-nums mt-1 text-right font-medium ${isGlobalHiddenMode ? 'text-sky-300' : 'text-blue-600'}`}>
                  {formatEuro(monthEuro)}
                </p>
              </div>
            );
          })}
        </div>

        <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
          <div className="text-[11px] font-medium">
            {!isSumValid ? (
              <span className="text-rose-600 font-semibold">
                La somme doit être égale à 100 % (écart : {(draftPctSum - 100).toFixed(2)} %).
              </span>
            ) : saveMessage ? (
              <span className="text-sky-600 font-semibold inline-flex items-center gap-1">
                <CheckCircle2 size={13} /> {saveMessage}
              </span>
            ) : (
              <span className={isGlobalHiddenMode ? 'text-slate-400' : 'text-slate-500'}>
                Modifié ici, synchronisé automatiquement avec Chat-Hôtel.
              </span>
            )}
          </div>

          <button
            type="button"
            disabled={!isSumValid || isSaving}
            onClick={handleSaveConfig}
            className={`px-4 py-1.5 rounded-xl text-xs font-bold flex items-center gap-1.5 transition-all ${
              !isSumValid || isSaving
                ? 'bg-slate-300 text-slate-500 cursor-not-allowed'
                : 'bg-blue-600 text-white hover:bg-blue-700 shadow-xs'
            }`}
          >
            <Save size={13} />
            {isSaving ? 'Enregistrement...' : `Enregistrer ${configYear}`}
          </button>
        </div>
      </div>
    );
  };

  if (variant === 'settings') {
    return (
      <div className="bg-white p-4 rounded-xl border border-blue-100/80 shadow-xs space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <div className="p-2 rounded-lg bg-gradient-to-br from-blue-600 to-violet-500 text-white">
              <Target size={15} />
            </div>
            <div>
              <h3 className="text-xs font-black text-slate-900 uppercase">
                Objectif annuel commun (Ka'nine + Chat-Hôtel)
              </h3>
              <p className="text-[11px] text-slate-500">
                Configuration centralisée ici et lue automatiquement par Chat-Hôtel.
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={handleForceSync}
            disabled={isSyncing}
            className="px-3 py-1.5 rounded-lg bg-slate-100 hover:bg-blue-50 text-slate-700 hover:text-blue-700 text-[11px] font-bold flex items-center gap-1.5 transition-colors"
          >
            <RefreshCw size={12} className={isSyncing ? 'animate-spin' : ''} />
            Synchroniser le CA
          </button>
        </div>
        {renderConfigPanel()}
      </div>
    );
  }

  const alertConfig = (() => {
    switch (analytics.status) {
      case 'unset':
        return {
          cls: isGlobalHiddenMode
            ? 'bg-slate-800 border-slate-700 text-slate-300'
            : 'bg-blue-50/70 border-blue-200/70 text-blue-800',
          icon: <Target size={15} className="text-blue-500 shrink-0" />,
          text: `Définissez votre objectif annuel commun ${selectedYear} pour activer la courbe et les alertes.`
        };
      case 'goal_reached':
        return {
          cls: isGlobalHiddenMode
            ? 'bg-sky-900/40 border-sky-600/60 text-sky-200'
            : 'bg-sky-50 border-sky-200 text-sky-800',
          icon: <CheckCircle2 size={15} className="text-sky-500 shrink-0" />,
          text: `Objectif annuel ${selectedYear} atteint (${analytics.annualPct.toFixed(1)} %) !`
        };
      case 'on_track':
        return {
          cls: isGlobalHiddenMode
            ? 'bg-blue-950/60 border-blue-700/60 text-sky-200'
            : 'bg-blue-50 border-blue-200 text-blue-900',
          icon: <TrendingUp size={15} className="text-blue-500 shrink-0" />,
          text: `En avance sur l'objectif à date (+${formatEuro(analytics.variance)} · ${analytics.pacingPct.toFixed(0)} % de l'attendu).`
        };
      case 'near':
        return {
          cls: isGlobalHiddenMode
            ? 'bg-amber-950/40 border-amber-600/60 text-amber-200'
            : 'bg-amber-50 border-amber-200 text-amber-900',
          icon: <AlertTriangle size={15} className="text-amber-500 shrink-0" />,
          text: `Rythme légèrement inférieur à l'objectif (${formatEuro(analytics.variance)} · ${analytics.pacingPct.toFixed(0)} % de l'attendu).`
        };
      default:
        return {
          cls: isGlobalHiddenMode
            ? 'bg-rose-950/50 border-rose-700/60 text-rose-200'
            : 'bg-rose-50 border-rose-200 text-rose-900',
          icon: <TrendingDown size={15} className="text-rose-500 shrink-0" />,
          text: `Alerte objectif : sous le seuil de ${analytics.warningPct}% (${formatEuro(analytics.variance)} · ${analytics.pacingPct.toFixed(0)} % de l'attendu à date).`
        };
    }
  })();

  const CustomTooltip = ({ active, payload, label }: any) => {
    if (!active || !payload?.length) return null;
    const row = payload[0]?.payload;
    if (!row) return null;

    if (chartMode === 'cumulative') {
      const realized = isGlobalHiddenMode ? row.cumCombined : row.cumOfficial;
      const ecart = realized !== null && realized !== undefined ? realized - row.cumTarget : null;
      return (
        <div
          className={`rounded-xl border px-3 py-2.5 shadow-lg text-xs space-y-1 ${
            isGlobalHiddenMode
              ? 'bg-slate-900 border-slate-700 text-slate-100'
              : 'bg-white border-blue-100 text-slate-800'
          }`}
        >
          <p className={`font-bold ${isGlobalHiddenMode ? 'text-sky-300' : 'text-blue-900'}`}>
            Cumul fin {row.fullName} {selectedYear}
          </p>
          <div className="flex justify-between gap-4 tabular-nums">
            <span className="text-violet-500 font-semibold">Objectif cumulé</span>
            <span className="font-bold">{formatEuro(row.cumTarget, 0)}</span>
          </div>
          {realized !== null && realized !== undefined && (
            <>
              <div className="flex justify-between gap-4 tabular-nums">
                <span className={isGlobalHiddenMode ? 'text-sky-400 font-semibold' : 'text-blue-600 font-semibold'}>
                  {isGlobalHiddenMode ? 'Total global (Off.+Caché)' : 'Réalisé cumulé'}
                </span>
                <span className="font-bold">{formatEuro(realized, 0)}</span>
              </div>
              <div className={`border-t pt-1 mt-1 space-y-0.5 text-[11px] ${isGlobalHiddenMode ? 'border-slate-700 text-slate-300' : 'border-slate-100 text-slate-500'}`}>
                <div className="flex justify-between gap-4 tabular-nums">
                  <span>Ka'nine off.</span>
                  <span>{formatEuro(row.cumKanineOff || 0, 0)}</span>
                </div>
                <div className="flex justify-between gap-4 tabular-nums">
                  <span>Chat-Hôtel off.</span>
                  <span>{formatEuro(row.cumChatOff || 0, 0)}</span>
                </div>
                {isGlobalHiddenMode && (
                  <>
                    <div className="flex justify-between gap-4 tabular-nums text-amber-300">
                      <span>Ka'nine caché</span>
                      <span>{formatEuro(row.cumKanineHid || 0, 0)}</span>
                    </div>
                    <div className="flex justify-between gap-4 tabular-nums text-amber-300">
                      <span>Chat-Hôtel caché</span>
                      <span>{formatEuro(row.cumChatHid || 0, 0)}</span>
                    </div>
                  </>
                )}
              </div>
              {ecart !== null && (
                <div className={`flex justify-between gap-4 tabular-nums font-bold pt-0.5 ${ecart >= 0 ? 'text-sky-500' : 'text-rose-500'}`}>
                  <span>Écart</span>
                  <span>
                    {ecart >= 0 ? '+' : ''}
                    {formatEuro(ecart, 0)}
                  </span>
                </div>
              )}
            </>
          )}
        </div>
      );
    }

    return (
      <div
        className={`rounded-xl border px-3 py-2.5 shadow-lg text-xs space-y-1 ${
          isGlobalHiddenMode
            ? 'bg-slate-900 border-slate-700 text-slate-100'
            : 'bg-white border-blue-100 text-slate-800'
        }`}
      >
        <p className={`font-bold ${isGlobalHiddenMode ? 'text-sky-300' : 'text-blue-900'}`}>
          {row.fullName} {selectedYear} ({row.pct}%)
        </p>
        <div className="flex justify-between gap-4 tabular-nums">
          <span className="text-violet-500 font-semibold">Objectif du mois</span>
          <span className="font-bold">{formatEuro(row.monthTarget, 0)}</span>
        </div>
        <div className="flex justify-between gap-4 tabular-nums">
          <span className="text-blue-500">Ka'nine off.</span>
          <span className="font-semibold">{formatEuro(row.kanineOfficial, 0)}</span>
        </div>
        <div className="flex justify-between gap-4 tabular-nums">
          <span className="text-sky-500">Chat-Hôtel off.</span>
          <span className="font-semibold">{formatEuro(row.chatHotelOfficial, 0)}</span>
        </div>
        {isGlobalHiddenMode && (
          <div className="flex justify-between gap-4 tabular-nums text-amber-400">
            <span>Caché cumulé (2 sites)</span>
            <span className="font-semibold">{formatEuro(row.monthHidden, 0)}</span>
          </div>
        )}
        <div className={`border-t pt-1 flex justify-between gap-4 tabular-nums font-bold ${isGlobalHiddenMode ? 'border-slate-700' : 'border-slate-100'}`}>
          <span>Total {label}</span>
          <span>{formatEuro(isGlobalHiddenMode ? row.monthCombined : row.monthOfficial, 0)}</span>
        </div>
      </div>
    );
  };

  return (
    <div
      className={`rounded-2xl border p-4 shadow-xs space-y-3.5 transition-colors ${
        isGlobalHiddenMode
          ? 'bg-slate-900 border-slate-700 text-white'
          : 'bg-white border-blue-100/80 text-slate-900'
      }`}
    >
      {/* Header */}
      <div className="flex flex-wrap items-center justify-between gap-2.5">
        <div className="flex items-center gap-2.5">
          <div
            className={`p-2 rounded-xl shadow-xs ${
              isGlobalHiddenMode
                ? 'bg-gradient-to-br from-sky-500 to-violet-600 text-white'
                : 'bg-gradient-to-br from-blue-600 to-violet-500 text-white'
            }`}
          >
            <Target size={16} />
          </div>
          <div>
            <div className="flex items-center gap-2 flex-wrap">
              <h3 className={`font-serif text-base leading-tight ${isGlobalHiddenMode ? 'text-white' : 'text-slate-900'}`}>
                Objectif annuel commun {selectedYear}
              </h3>
              <span
                className={`text-[10px] font-bold px-2 py-0.5 rounded-md ${
                  isGlobalHiddenMode
                    ? 'bg-amber-500/20 text-amber-300 border border-amber-500/30'
                    : 'bg-blue-50 text-blue-700 border border-blue-100'
                }`}
              >
                {isGlobalHiddenMode ? 'Global (Off. + Caché)' : "Ka'nine + Chat-Hôtel"}
              </span>
            </div>
            <p className={`text-[11px] ${isGlobalHiddenMode ? 'text-slate-400' : 'text-slate-500'}`}>
              Courbe d'objectif saisonnalisée et réalisation cumulée à date
            </p>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {showHiddenUnlocked && (
            <div className="flex items-center bg-slate-800 p-0.5 rounded-xl border border-slate-700">
              <button
                type="button"
                onClick={() => setIncludeHiddenView(false)}
                className={`px-2.5 py-1 rounded-lg text-[10px] font-bold transition-all ${
                  !includeHiddenView ? 'bg-blue-600 text-white' : 'text-slate-400 hover:text-white'
                }`}
              >
                Officiel
              </button>
              <button
                type="button"
                onClick={() => setIncludeHiddenView(true)}
                className={`px-2.5 py-1 rounded-lg text-[10px] font-bold transition-all flex items-center gap-1 ${
                  includeHiddenView ? 'bg-amber-500 text-slate-950' : 'text-slate-400 hover:text-white'
                }`}
              >
                <Eye size={11} /> Off. + Caché
              </button>
              {onHideHidden && (
                <button
                  type="button"
                  onClick={onHideHidden}
                  className="p-1 ml-0.5 text-slate-400 hover:text-rose-400 rounded-lg"
                  title="Masquer le mode avancé"
                >
                  <EyeOff size={12} />
                </button>
              )}
            </div>
          )}

          <div
            className={`flex p-0.5 rounded-xl border ${
              isGlobalHiddenMode ? 'bg-slate-800 border-slate-700' : 'bg-blue-50/70 border-blue-100'
            }`}
          >
            <button
              type="button"
              onClick={() => setChartMode('cumulative')}
              className={`px-2.5 py-1 rounded-lg text-[11px] font-bold flex items-center gap-1 transition-all ${
                chartMode === 'cumulative'
                  ? 'bg-blue-600 text-white shadow-xs'
                  : isGlobalHiddenMode
                    ? 'text-slate-400 hover:text-white'
                    : 'text-slate-600 hover:text-blue-700'
              }`}
            >
              <Activity size={12} /> Cumulé
            </button>
            <button
              type="button"
              onClick={() => setChartMode('monthly')}
              className={`px-2.5 py-1 rounded-lg text-[11px] font-bold flex items-center gap-1 transition-all ${
                chartMode === 'monthly'
                  ? 'bg-blue-600 text-white shadow-xs'
                  : isGlobalHiddenMode
                    ? 'text-slate-400 hover:text-white'
                    : 'text-slate-600 hover:text-blue-700'
              }`}
            >
              <BarChart3 size={12} /> Mensuel
            </button>
          </div>

          <button
            type="button"
            onClick={() => setIsConfigOpen((prev) => !prev)}
            className={`px-3 py-1.5 rounded-xl text-[11px] font-bold border flex items-center gap-1.5 transition-all ${
              isConfigOpen
                ? 'bg-blue-600 text-white border-blue-600'
                : isGlobalHiddenMode
                  ? 'bg-slate-800 text-slate-200 border-slate-700 hover:bg-slate-700'
                  : 'bg-white text-blue-700 border-blue-200 hover:bg-blue-50'
            }`}
          >
            <Settings2 size={13} /> Paramétrer
          </button>
        </div>
      </div>

      {/* Alert Banner */}
      <div className={`px-3 py-2 rounded-xl border flex flex-wrap items-center justify-between gap-2 text-xs font-semibold ${alertConfig.cls}`}>
        <div className="flex items-center gap-2 min-w-0">
          {alertConfig.icon}
          <span className="truncate sm:whitespace-normal">{alertConfig.text}</span>
        </div>
        {analytics.status === 'unset' && (
          <button
            type="button"
            onClick={() => setIsConfigOpen(true)}
            className="px-2.5 py-1 bg-blue-600 text-white rounded-lg text-[11px] font-bold hover:bg-blue-700 shrink-0"
          >
            Configurer
          </button>
        )}
      </div>

      {/* Config Panel (collapsible) */}
      {isConfigOpen && renderConfigPanel()}

      {/* Compact KPI Row */}
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-2.5">
        <div className={`p-3 rounded-xl border ${isGlobalHiddenMode ? 'bg-slate-800/70 border-slate-700' : 'bg-slate-50/80 border-slate-100'}`}>
          <p className={`text-[10px] font-bold uppercase ${isGlobalHiddenMode ? 'text-slate-400' : 'text-slate-500'}`}>
            Objectif {selectedYear}
          </p>
          <p className="text-lg font-serif tabular-nums mt-0.5">{formatEuro(analytics.annualTarget, 0)}</p>
          <p className={`text-[10px] tabular-nums ${isGlobalHiddenMode ? 'text-slate-400' : 'text-slate-400'}`}>
            Seuil alerte : {analytics.warningPct}%
          </p>
        </div>

        <div className={`p-3 rounded-xl border ${isGlobalHiddenMode ? 'bg-slate-800/70 border-slate-700' : 'bg-violet-50/60 border-violet-100'}`}>
          <p className={`text-[10px] font-bold uppercase ${isGlobalHiddenMode ? 'text-violet-300' : 'text-violet-600'}`}>
            Attendu à date
          </p>
          <p className="text-lg font-serif tabular-nums mt-0.5">{formatEuro(analytics.expectedToDate, 0)}</p>
          <p className={`text-[10px] tabular-nums ${isGlobalHiddenMode ? 'text-slate-400' : 'text-violet-500'}`}>
            {analytics.annualTarget > 0 ? `${((analytics.expectedToDate / analytics.annualTarget) * 100).toFixed(1)}% de l'année` : 'Non défini'}
          </p>
        </div>

        <div className={`p-3 rounded-xl border ${isGlobalHiddenMode ? 'bg-slate-800/70 border-sky-700/60' : 'bg-blue-50/60 border-blue-100'}`}>
          <p className={`text-[10px] font-bold uppercase ${isGlobalHiddenMode ? 'text-sky-300' : 'text-blue-600'}`}>
            {isGlobalHiddenMode ? 'Réalisé global' : 'Réalisé à date'}
          </p>
          <p className="text-lg font-serif tabular-nums mt-0.5">{formatEuro(analytics.displayedToDate, 0)}</p>
          <p className={`text-[10px] tabular-nums truncate ${isGlobalHiddenMode ? 'text-slate-300' : 'text-slate-500'}`}>
            K {formatEuro(isGlobalHiddenMode ? analytics.totalKanineOff + analytics.totalKanineHid : analytics.totalKanineOff)} · CH {formatEuro(isGlobalHiddenMode ? analytics.totalChatOff + analytics.totalChatHid : analytics.totalChatOff)}
          </p>
        </div>

        <div className={`p-3 rounded-xl border ${isGlobalHiddenMode ? 'bg-slate-800/70 border-slate-700' : 'bg-amber-50/60 border-amber-100'}`}>
          <p className={`text-[10px] font-bold uppercase ${isGlobalHiddenMode ? 'text-amber-300' : 'text-amber-700'}`}>
            {analytics.variance >= 0 ? 'Avance à date' : 'Écart à date'}
          </p>
          <p
            className={`text-lg font-serif tabular-nums mt-0.5 ${
              analytics.status === 'unset'
                ? ''
                : analytics.variance >= 0
                  ? 'text-sky-500'
                  : 'text-rose-500'
            }`}
          >
            {analytics.status === 'unset'
              ? '—'
              : `${analytics.variance >= 0 ? '+' : ''}${formatEuro(analytics.variance, 0)}`}
          </p>
          <p className={`text-[10px] tabular-nums ${isGlobalHiddenMode ? 'text-slate-400' : 'text-slate-500'}`}>
            Reste annuel : {formatEuro(analytics.remaining, 0)}
          </p>
        </div>
      </div>

      {/* Extra Breakdown Strip ONLY when Hidden Global mode is active */}
      {isGlobalHiddenMode && (
        <div className="grid grid-cols-2 sm:grid-cols-5 gap-2 bg-slate-800/90 border border-slate-700 rounded-xl p-2.5 text-[11px]">
          <div className="flex flex-col">
            <span className="text-slate-400">Ka'nine off.</span>
            <span className="font-bold text-blue-300 tabular-nums">{formatEuro(analytics.totalKanineOff, 2)}</span>
          </div>
          <div className="flex flex-col">
            <span className="text-slate-400">Ka'nine caché</span>
            <span className="font-bold text-amber-300 tabular-nums">{formatEuro(analytics.totalKanineHid, 2)}</span>
          </div>
          <div className="flex flex-col">
            <span className="text-slate-400">Chat-Hôtel off.</span>
            <span className="font-bold text-sky-300 tabular-nums">{formatEuro(analytics.totalChatOff, 2)}</span>
          </div>
          <div className="flex flex-col">
            <span className="text-slate-400">Chat-Hôtel caché</span>
            <span className="font-bold text-amber-300 tabular-nums">{formatEuro(analytics.totalChatHid, 2)}</span>
          </div>
          <div className="flex flex-col col-span-2 sm:col-span-1 border-t sm:border-t-0 sm:border-l border-slate-700 pt-1.5 sm:pt-0 sm:pl-2.5">
            <span className="text-sky-200 font-semibold">Total cumulé</span>
            <span className="font-black text-white tabular-nums">{formatEuro(analytics.totalCombined, 2)}</span>
          </div>
        </div>
      )}

      {/* Curve / Bar Chart */}
      <div className="h-[245px] w-full">
        <ResponsiveContainer width="100%" height="100%">
          <ComposedChart data={analytics.points} margin={{ top: 10, right: 12, left: -6, bottom: 0 }}>
            <defs>
              <linearGradient id="objOfficialFill" x1="0" y1="0" x2="0" y2="1">
                <stop offset="0%" stopColor="#2563eb" stopOpacity={0.28} />
                <stop offset="100%" stopColor="#38bdf8" stopOpacity={0.03} />
              </linearGradient>
              <linearGradient id="objCombinedFill" x1="0" y1="0" x2="0" y2="1">
                <stop offset="0%" stopColor="#38bdf8" stopOpacity={0.32} />
                <stop offset="100%" stopColor="#0284c7" stopOpacity={0.04} />
              </linearGradient>
            </defs>
            <CartesianGrid strokeDasharray="3 3" vertical={false} stroke={isGlobalHiddenMode ? '#334155' : '#edf2f7'} />
            <XAxis
              dataKey="name"
              axisLine={false}
              tickLine={false}
              tick={{ fontSize: 11, fill: isGlobalHiddenMode ? '#94a3b8' : '#64748b' }}
            />
            <YAxis
              axisLine={false}
              tickLine={false}
              tick={{ fontSize: 11, fill: isGlobalHiddenMode ? '#94a3b8' : '#64748b' }}
              tickFormatter={(v) => (v >= 1000 ? `${Math.round(v / 100) / 10}k` : `${v}`)}
            />
            <Tooltip content={<CustomTooltip />} />
            {selectedYear === currentYear && (
              <ReferenceLine
                x={MONTHS_SHORT[currentMonth]}
                stroke={isGlobalHiddenMode ? '#64748b' : '#94a3b8'}
                strokeDasharray="3 3"
              />
            )}

            {chartMode === 'cumulative' ? (
              <>
                <Area
                  type="monotone"
                  dataKey={isGlobalHiddenMode ? 'cumCombined' : 'cumOfficial'}
                  name={isGlobalHiddenMode ? 'Total global' : 'Réalisé cumulé'}
                  stroke={isGlobalHiddenMode ? '#38bdf8' : '#2563eb'}
                  strokeWidth={2.5}
                  fill={isGlobalHiddenMode ? 'url(#objCombinedFill)' : 'url(#objOfficialFill)'}
                  connectNulls={false}
                  dot={{ r: 3, fill: isGlobalHiddenMode ? '#38bdf8' : '#2563eb' }}
                  activeDot={{ r: 5 }}
                />
                {isGlobalHiddenMode && (
                  <Line
                    type="monotone"
                    dataKey="cumOfficial"
                    name="Officiel seul"
                    stroke="#60a5fa"
                    strokeWidth={1.8}
                    dot={false}
                    connectNulls={false}
                  />
                )}
                <Line
                  type="monotone"
                  dataKey="cumTarget"
                  name="Objectif cumulé"
                  stroke={isGlobalHiddenMode ? '#a78bfa' : '#7c3aed'}
                  strokeWidth={2}
                  strokeDasharray="6 4"
                  dot={{ r: 2.5, fill: isGlobalHiddenMode ? '#a78bfa' : '#7c3aed' }}
                />
              </>
            ) : (
              <>
                <Bar
                  dataKey="kanineOfficial"
                  stackId="rev"
                  name="Ka'nine off."
                  fill="#2563eb"
                  radius={[0, 0, 0, 0]}
                  maxBarSize={32}
                />
                <Bar
                  dataKey="chatHotelOfficial"
                  stackId="rev"
                  name="Chat-Hôtel off."
                  fill="#38bdf8"
                  radius={isGlobalHiddenMode ? [0, 0, 0, 0] : [5, 5, 0, 0]}
                  maxBarSize={32}
                />
                {isGlobalHiddenMode && (
                  <Bar
                    dataKey="monthHidden"
                    stackId="rev"
                    name="Caché (2 sites)"
                    fill="#f59e0b"
                    radius={[5, 5, 0, 0]}
                    maxBarSize={32}
                  />
                )}
                <Line
                  type="monotone"
                  dataKey="monthTarget"
                  name="Objectif mensuel"
                  stroke={isGlobalHiddenMode ? '#a78bfa' : '#7c3aed'}
                  strokeWidth={2}
                  strokeDasharray="5 3"
                  dot={{ r: 3, fill: isGlobalHiddenMode ? '#a78bfa' : '#7c3aed' }}
                />
              </>
            )}
          </ComposedChart>
        </ResponsiveContainer>
      </div>

      {/* Subtle legend + Chat-Hôtel sync line */}
      <div className={`flex flex-wrap items-center justify-between gap-2 pt-1 text-[11px] border-t ${isGlobalHiddenMode ? 'border-slate-800 text-slate-400' : 'border-slate-100 text-slate-500'}`}>
        <div className="flex flex-wrap items-center gap-3">
          <span className="inline-flex items-center gap-1.5">
            <span className={`w-3 h-0.5 border-t-2 border-dashed ${isGlobalHiddenMode ? 'border-violet-400' : 'border-violet-600'}`} />
            Objectif
          </span>
          {chartMode === 'cumulative' ? (
            <>
              <span className="inline-flex items-center gap-1.5">
                <span className={`w-3 h-0.5 ${isGlobalHiddenMode ? 'bg-sky-400' : 'bg-blue-600'}`} />
                {isGlobalHiddenMode ? 'Total global' : 'Réalisé cumulé'}
              </span>
              {isGlobalHiddenMode && (
                <span className="inline-flex items-center gap-1.5">
                  <span className="w-3 h-0.5 bg-blue-400" />
                  Officiel seul
                </span>
              )}
            </>
          ) : (
            <>
              <span className="inline-flex items-center gap-1.5">
                <span className="w-2.5 h-2.5 rounded-xs bg-blue-600" /> Ka'nine
              </span>
              <span className="inline-flex items-center gap-1.5">
                <span className="w-2.5 h-2.5 rounded-xs bg-sky-400" /> Chat-Hôtel
              </span>
              {isGlobalHiddenMode && (
                <span className="inline-flex items-center gap-1.5">
                  <span className="w-2.5 h-2.5 rounded-xs bg-amber-500" /> Caché
                </span>
              )}
            </>
          )}
        </div>

        <div className="flex items-center gap-2">
          <span>
            {hasChatHotelOfficialData
              ? `Chat-Hôtel synchronisé${isGlobalHiddenMode && !hasChatHotelHiddenData ? ' (données cachées en attente)' : ''}`
              : 'Chat-Hôtel : en attente de connexion'}
          </span>
          <button
            type="button"
            onClick={handleForceSync}
            disabled={isSyncing}
            className={`p-1 rounded-md transition-colors ${isGlobalHiddenMode ? 'hover:bg-slate-800 text-slate-400 hover:text-white' : 'hover:bg-blue-50 text-slate-400 hover:text-blue-600'}`}
            title="Forcer la synchronisation des totaux Ka'nine"
          >
            <RefreshCw size={12} className={isSyncing ? 'animate-spin' : ''} />
          </button>
        </div>
      </div>
    </div>
  );
};

export default SharedObjectiveCard;
