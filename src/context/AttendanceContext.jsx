import React, { createContext, useContext, useState, useEffect, useRef, useCallback } from 'react';
import { INITIAL_EMPLOYEES, ADMIN_USER, DEFAULT_SHIFT_POLICY, generateInitialRecords } from '../mockData';
import { getUserCoordinates, getAddressFromCoords, checkLateness, getISTTime, getISTDateString, sortDiariesDescending, toComparableDate, parseTimeToSeconds, toIstIso } from '../utils/geoUtils';
import { supabase } from '../lib/supabase';
import { uploadFileToStorage, uploadFileResult, deleteFileFromStorage } from '../utils/storageUtils';

const AttendanceContext = createContext(null);

const SYNC_COOLDOWN_MS = 5 * 60 * 1000; // 5-minute cooldown for automatic background re-syncs
const MAX_INLINE_DATA_URL_LEN = 150000; // Never embed large base64 files (> ~110 KB) in Postgres JSONB

const formatSyncErrorMessage = (err) => {
  const msg = typeof err === 'string' ? err : (err?.message || err?.details || '');
  if (!msg) return 'Unable to sync with Supabase cloud database.';
  if (msg.includes('exceed_egress_quota') || msg.includes('restricted')) {
    return 'Supabase project is restricted (egress quota exceeded). Changes are saved locally and will sync once restored.';
  }
  return msg;
};

const stripPendingAndLargeData = (obj, fileKeys = ['fileData', 'capturedPhoto', 'avatar', 'esign']) => {
  if (!obj || typeof obj !== 'object') return obj;
  const { _pendingSync, ...rest } = obj;
  const cleaned = { ...rest };
  fileKeys.forEach((key) => {
    const val = cleaned[key];
    if (typeof val === 'string' && val.startsWith('data:') && val.length > MAX_INLINE_DATA_URL_LEN) {
      cleaned[key] = null;
    }
  });
  return cleaned;
};

const sortRecordsDescending = (list) => {
  if (!Array.isArray(list)) return [];
  return [...list].sort((a, b) => {
    const dateA = a.date || (a.clockInIso ? a.clockInIso.split('T')[0] : '');
    const dateB = b.date || (b.clockInIso ? b.clockInIso.split('T')[0] : '');
    if (dateA !== dateB) return dateB.localeCompare(dateA);
    const timeA = a.clockInIso ? new Date(a.clockInIso).getTime() : 0;
    const timeB = b.clockInIso ? new Date(b.clockInIso).getTime() : 0;
    if (timeA !== timeB) return timeB - timeA;
    return (b.id || '').localeCompare(a.id || '');
  });
};

const reconcileRecordWithDiaries = (item, allDiaries, todayIst) => {
  const isPastDay = item.date && item.date < todayIst;

  if (isPastDay) {
    const matchingDiary = (allDiaries || []).find(d =>
      d.employeeId === item.employeeId && (d.date === item.date || toComparableDate(d.date) === toComparableDate(item.date))
    );

    if (matchingDiary && matchingDiary.submittedAt) {
      const submittedTime = matchingDiary.submittedAt;
      const isAfterClockIn = !item.clockInTime || parseTimeToSeconds(submittedTime) >= parseTimeToSeconds(item.clockInTime);
      if (isAfterClockIn && (item.autoClosed || item.status === 'CLOCK_IN' || (item.clockOutTime === '06:00 PM' && submittedTime !== '06:00 PM'))) {
        const isEarly = parseTimeToSeconds(submittedTime) < parseTimeToSeconds('06:00 PM');
        return {
          changed: true,
          record: {
            ...item,
            status: 'CLOCK_OUT',
            clockOutTime: submittedTime,
            clockOutIso: matchingDiary.createdAt || toIstIso(item.date, submittedTime),
            workDiarySubmitted: true,
            isEarlyClockOut: isEarly,
            autoClosed: false
          }
        };
      }
    } else if (item.status === 'CLOCK_IN') {
      return {
        changed: true,
        record: {
          ...item,
          status: 'CLOCK_OUT',
          clockOutTime: '06:00 PM',
          clockOutIso: `${item.date}T18:00:00+05:30`,
          autoClosed: true
        }
      };
    }
  } else if (item.clockInTime && item.clockOutTime) {
    const inSec = parseTimeToSeconds(item.clockInTime);
    const outSec = parseTimeToSeconds(item.clockOutTime);
    if (outSec < inSec) {
      return {
        changed: true,
        record: {
          ...item,
          status: 'CLOCK_IN',
          clockOutTime: null,
          clockOutIso: null,
          isEarlyClockOut: false
        }
      };
    }
  }

  return { changed: false, record: item };
};

// Helper to generate a clean SVG initials avatar if no photo uploaded
const generateInitialsAvatar = (name) => {
  const initial = (name || 'E').trim().charAt(0).toUpperCase();
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="150" height="150" viewBox="0 0 150 150">
    <rect width="150" height="150" fill="#3B82F6"/>
    <text x="50%" y="54%" dominant-baseline="middle" text-anchor="middle" fill="#FFFFFF" font-size="68" font-family="sans-serif" font-weight="bold">${initial}</text>
  </svg>`;
  return `data:image/svg+xml;utf8,${encodeURIComponent(svg)}`;
};

// Helper to safely set localStorage without crashing the app on QuotaExceededError
const safeSetLocalStorage = (key, value) => {
  try {
    const stringified = typeof value === 'string' ? value : JSON.stringify(value);
    localStorage.setItem(key, stringified);
  } catch (err) {
    console.warn(`localStorage quota exceeded for key "${key}". Cloud sync continues safely.`, err);
    if (err && (err.name === 'QuotaExceededError' || err.code === 22)) {
      try {
        localStorage.removeItem('intime_employees');
        localStorage.removeItem('intime_records');
      } catch (e) { }
    }
  }
};

export const AttendanceProvider = ({ children }) => {
  const PURGE_KEY = 'intime_purge_v14_storage_quota_fix';

  // Theme mode ('light' | 'dark') - Light Mode by default!
  const [theme, setTheme] = useState(() => {
    try {
      return localStorage.getItem('intime_theme') || 'light';
    } catch (e) {
      return 'light';
    }
  });

  // Apply theme to document root element
  useEffect(() => {
    document.documentElement.setAttribute('data-theme', theme);
    safeSetLocalStorage('intime_theme', theme);
  }, [theme]);

  const toggleTheme = () => {
    setTheme(prev => (prev === 'light' ? 'dark' : 'light'));
  };

  // Helper to ensure Prakash's records are completely omitted and purged from all views & states
  const isPrakashRecord = (item) => {
    if (!item) return false;
    const str = (
      (item.name || '') + ' ' +
      (item.firstName || '') + ' ' +
      (item.lastName || '') + ' ' +
      (item.employeeName || '') + ' ' +
      (item.email || '') + ' ' +
      (item.companyEmail || '') + ' ' +
      (item.personalEmail || '') + ' ' +
      (item.employeeId || '') + ' ' +
      (item.id || '')
    ).toLowerCase();
    return str.includes('prakash');
  };

  const [employees, setEmployees] = useState(() => {
    try {
      if (!localStorage.getItem(PURGE_KEY)) {
        localStorage.removeItem('intime_employees');
        localStorage.removeItem('intime_records');
        localStorage.removeItem('intime_user');
        localStorage.removeItem('intime_payslips');
        localStorage.removeItem('intime_documents');
        localStorage.removeItem('intime_leaves');
        localStorage.removeItem('intime_work_diaries');
        safeSetLocalStorage(PURGE_KEY, 'true');
        return [];
      }
      const saved = localStorage.getItem('intime_employees');
      return saved ? JSON.parse(saved).filter(e => !isPrakashRecord(e)) : INITIAL_EMPLOYEES;
    } catch (e) {
      return INITIAL_EMPLOYEES;
    }
  });

  const [records, setRecords] = useState(() => {
    if (!localStorage.getItem(PURGE_KEY)) {
      return [];
    }
    const saved = localStorage.getItem('intime_records');
    if (saved) {
      try {
        const parsed = JSON.parse(saved).filter(r => !isPrakashRecord(r));
        const todayIst = getISTDateString();
        const savedDiariesRaw = localStorage.getItem('intime_work_diaries');
        const savedDiaries = savedDiariesRaw ? JSON.parse(savedDiariesRaw) : [];

        const reconciled = parsed.map(item => reconcileRecordWithDiaries(item, savedDiaries, todayIst).record);
        return sortRecordsDescending(reconciled);
      } catch (e) {
        console.error("Failed to parse saved records", e);
      }
    }
    return generateInitialRecords();
  });

  // Logged in user profile & session
  const [currentUser, setCurrentUser] = useState(() => {
    if (!localStorage.getItem(PURGE_KEY)) return null;
    const saved = localStorage.getItem('intime_user');
    return saved ? JSON.parse(saved) : null;
  });

  // Cloud sync status & error state
  const [syncError, setSyncError] = useState(null);
  const [isSyncing, setIsSyncing] = useState(false);
  const [lastSyncedAt, setLastSyncedAt] = useState(null);
  const currentUserRef = useRef(currentUser);
  const lastSyncTimestampRef = useRef(0);
  const syncInFlightRef = useRef(null);
  const syncErrorRef = useRef(null);

  useEffect(() => {
    currentUserRef.current = currentUser;
  }, [currentUser]);

  useEffect(() => {
    syncErrorRef.current = syncError;
  }, [syncError]);

  // Shift policy config
  const [shiftPolicy, setShiftPolicy] = useState(() => {
    const saved = localStorage.getItem('intime_shift_policy');
    return saved ? JSON.parse(saved) : DEFAULT_SHIFT_POLICY;
  });

  // Payslips list
  const [payslips, setPayslips] = useState(() => {
    const saved = localStorage.getItem('intime_payslips');
    return saved ? JSON.parse(saved) : [];
  });

  // Employee Documents list
  const [documents, setDocuments] = useState(() => {
    const saved = localStorage.getItem('intime_documents');
    return saved ? JSON.parse(saved) : [];
  });

  // Leaves list
  const [leaves, setLeaves] = useState(() => {
    const saved = localStorage.getItem('intime_leaves');
    return saved ? JSON.parse(saved) : [];
  });

  // Daily Work Diaries list (strictly sorted latest on top)
  const [workDiaries, setWorkDiaries] = useState(() => {
    const saved = localStorage.getItem('intime_work_diaries');
    if (saved) {
      try {
        const parsed = JSON.parse(saved);
        return sortDiariesDescending(parsed.filter(d => !isPrakashRecord(d)));
      } catch (e) {
        console.error("Failed to parse saved work diaries", e);
      }
    }
    return [];
  });

  // Helper push functions for instant database writes with error checking
  const saveEmployeeToSupabase = async (emp) => {
    try {
      if (!supabase) return false;
      const cleanEmp = stripPendingAndLargeData(emp, ['avatar', 'esign']);
      const { error } = await supabase.from('employees').upsert({
        id: cleanEmp.id,
        employee_id: cleanEmp.employeeId || '',
        name: cleanEmp.name,
        email: cleanEmp.email,
        department: cleanEmp.department,
        data: cleanEmp
      });
      if (error) {
        console.error("Supabase Employee Upsert Error:", error);
        setSyncError(formatSyncErrorMessage(error));
        return false;
      }
      return true;
    } catch (e) {
      console.warn("Supabase write employee notice:", e);
      setSyncError(formatSyncErrorMessage(e));
      return false;
    }
  };

  const saveRecordToSupabase = async (rec) => {
    try {
      if (!supabase) return false;
      const cleanRec = stripPendingAndLargeData(rec, ['capturedPhoto']);
      const { error } = await supabase.from('attendance_records').upsert({
        id: cleanRec.id,
        employee_id: cleanRec.employeeId,
        date: cleanRec.date,
        data: cleanRec
      });
      if (error) {
        console.error("Supabase Record Upsert Error:", error);
        setSyncError(formatSyncErrorMessage(error));
        return false;
      }
      return true;
    } catch (e) {
      console.warn("Supabase write record notice:", e);
      setSyncError(formatSyncErrorMessage(e));
      return false;
    }
  };

  const savePayslipToSupabase = async (pay) => {
    try {
      if (!supabase) return false;
      const cleanPay = stripPendingAndLargeData(pay, ['fileData']);
      const { error } = await supabase.from('payslips').upsert({
        id: cleanPay.id,
        employee_id: cleanPay.employeeId,
        data: cleanPay
      });
      if (error) {
        console.error("Supabase Payslip Upsert Error:", error);
        setSyncError(formatSyncErrorMessage(error));
        return false;
      }
      return true;
    } catch (e) {
      console.warn("Supabase write payslip notice:", e);
      setSyncError(formatSyncErrorMessage(e));
      return false;
    }
  };

  const saveDocumentToSupabase = async (doc) => {
    try {
      if (!supabase) return false;
      const cleanDoc = stripPendingAndLargeData(doc, ['fileData']);
      const { error } = await supabase.from('documents').upsert({
        id: cleanDoc.id,
        employee_id: cleanDoc.employeeId,
        data: cleanDoc
      });
      if (error) {
        console.error("Supabase Document Upsert Error:", error);
        setSyncError(formatSyncErrorMessage(error));
        return false;
      }
      return true;
    } catch (e) {
      console.warn("Supabase write document notice:", e);
      setSyncError(formatSyncErrorMessage(e));
      return false;
    }
  };

  const saveLeaveToSupabase = async (leave) => {
    try {
      if (!supabase) return false;
      const cleanLeave = stripPendingAndLargeData(leave, []);
      const { error } = await supabase.from('leaves').upsert({
        id: cleanLeave.id,
        employee_id: cleanLeave.employeeId,
        data: cleanLeave
      });
      if (error) {
        console.error("Supabase Leave Upsert Error:", error);
        setSyncError(formatSyncErrorMessage(error));
        return false;
      }
      return true;
    } catch (e) {
      console.warn("Supabase write leave notice:", e);
      setSyncError(formatSyncErrorMessage(e));
      return false;
    }
  };

  const saveWorkDiaryToSupabase = async (diary) => {
    try {
      if (!supabase) return false;
      const cleanDiary = stripPendingAndLargeData(diary, []);
      const { error } = await supabase.from('work_diaries').upsert({
        id: cleanDiary.id,
        employee_id: cleanDiary.employeeId,
        data: cleanDiary
      });
      if (error) {
        console.error("Supabase Diary Upsert Error:", error);
        setSyncError(formatSyncErrorMessage(error));
        return false;
      }
      return true;
    } catch (e) {
      console.warn("Supabase write diary notice:", e);
      setSyncError(formatSyncErrorMessage(e));
      return false;
    }
  };

  const saveShiftPolicyToSupabase = async (policy) => {
    try {
      if (!supabase) return false;
      const { error } = await supabase.from('work_diaries').upsert({
        id: 'SYSTEM_SHIFT_POLICY',
        employee_id: 'SYSTEM',
        data: policy
      });
      if (error) {
        console.error("Supabase Policy Upsert Error:", error);
        setSyncError(formatSyncErrorMessage(error));
        return false;
      }
      return true;
    } catch (e) {
      console.warn("Supabase write policy notice:", e);
      setSyncError(formatSyncErrorMessage(e));
      return false;
    }
  };

  const updateShiftPolicy = (newPolicy) => {
    setShiftPolicy(newPolicy);
    safeSetLocalStorage('intime_shift_policy', newPolicy);
    saveShiftPolicyToSupabase(newPolicy);
  };

  // Modular sync functions for targeted, role-scoped table updates
  const RESCUE_EMP_KEY = 'intime_rescued_emp_nov24_v1';
  const RESCUE_DIARY_KEY = 'intime_rescued_diary_nov24_v1';
  const RESCUE_REC_KEY = 'intime_rescued_rec_nov24_v1';

  const syncEmployees = async () => {
    try {
      if (!supabase) return { ok: false };
      const { data: emps, error: empErr } = await supabase.from('employees').select('id,employee_id,data');
      if (empErr) {
        console.error("Sync Employees Error:", empErr);
        return { ok: false, error: empErr };
      }
      if (emps !== null) {
        const cloudMap = new Map();
        emps.forEach(row => {
          const item = row.data ? { ...row.data, id: row.id, employeeId: row.employee_id || row.data.employeeId } : row;
          if (!isPrakashRecord(item)) {
            cloudMap.set(item.id || item.email, item);
          }
        });

        // One-time rescue for employees registered while old Supabase was locked (Nov 24-30)
        if (!localStorage.getItem(RESCUE_EMP_KEY)) {
          try {
            const localEmps = JSON.parse(localStorage.getItem('intime_employees') || '[]');
            const localUser = JSON.parse(localStorage.getItem('intime_user') || 'null');
            const candidates = [...(Array.isArray(localEmps) ? localEmps : []), ...(localUser && localUser.roleType === 'EMPLOYEE' ? [localUser] : [])];
            for (const emp of candidates) {
              if (emp && emp.id && !isPrakashRecord(emp) && !cloudMap.has(emp.id)) {
                const ok = await saveEmployeeToSupabase(emp);
                if (ok) cloudMap.set(emp.id, emp);
              }
            }
            safeSetLocalStorage(RESCUE_EMP_KEY, 'true');
          } catch (rescueErr) {}
        }

        const cloudEmps = Array.from(cloudMap.values());
        setEmployees(cloudEmps);
        safeSetLocalStorage('intime_employees', cloudEmps);
        return { ok: true };
      }
      return { ok: false };
    } catch (e) {
      console.warn("Employees sync notice:", e);
      return { ok: false, error: e };
    }
  };

  const syncShiftPolicyOnly = async () => {
    try {
      if (!supabase) return { ok: false };
      const { data, error } = await supabase
        .from('work_diaries')
        .select('id,data')
        .eq('id', 'SYSTEM_SHIFT_POLICY')
        .maybeSingle();
      if (error) return { ok: false, error };
      if (data && data.data) {
        setShiftPolicy(data.data);
        safeSetLocalStorage('intime_shift_policy', data.data);
      }
      return { ok: true };
    } catch (e) {
      return { ok: false, error: e };
    }
  };

  const syncWorkDiaries = async (scopeEmployeeId = null) => {
    try {
      if (!supabase) return { ok: false, diaries: [] };
      let query = supabase.from('work_diaries').select('id,employee_id,data');
      if (scopeEmployeeId) {
        query = query.in('employee_id', [scopeEmployeeId, 'SYSTEM']);
      }
      const { data: diaries, error } = await query;
      if (error) {
        console.error("Sync Work Diaries Error:", error);
        return { ok: false, error, diaries: [] };
      }
      if (diaries !== null) {
        const policyRow = diaries.find(d => d.id === 'SYSTEM_SHIFT_POLICY');
        if (policyRow && policyRow.data) {
          setShiftPolicy(policyRow.data);
          safeSetLocalStorage('intime_shift_policy', policyRow.data);
        }

        const validDiaries = diaries.filter(d => d.id !== 'SYSTEM_SHIFT_POLICY' && !isPrakashRecord(d) && !isPrakashRecord(d.data));
        const cloudMap = new Map();
        validDiaries.forEach(row => {
          const item = row.data ? { ...row.data, id: row.id } : row;
          if (!isPrakashRecord(item)) {
            cloudMap.set(item.id, item);
          }
        });

        // Merge any local pending unsynced diaries (plus one-time rescue for Nov 24-30 outage window)
        try {
          const needsNovRescue = !localStorage.getItem(RESCUE_DIARY_KEY);
          const localRaw = localStorage.getItem('intime_work_diaries');
          const localDiaries = localRaw ? JSON.parse(localRaw) : [];
          for (const localDiary of localDiaries) {
            if (!localDiary || isPrakashRecord(localDiary)) continue;
            if (scopeEmployeeId && localDiary.employeeId !== scopeEmployeeId) continue;
            const dDate = toComparableDate(localDiary.date);
            const isOutageWindow = needsNovRescue && dDate >= '2026-11-24' && dDate <= '2026-11-30';
            if ((localDiary._pendingSync || isOutageWindow) && !cloudMap.has(localDiary.id)) {
              const ok = await saveWorkDiaryToSupabase(localDiary);
              cloudMap.set(localDiary.id, ok ? stripPendingAndLargeData(localDiary, []) : localDiary);
            }
          }
          if (needsNovRescue) safeSetLocalStorage(RESCUE_DIARY_KEY, 'true');
        } catch (mergeErr) {}

        const cloudDiaries = sortDiariesDescending(Array.from(cloudMap.values()));
        setWorkDiaries(cloudDiaries);
        safeSetLocalStorage('intime_work_diaries', cloudDiaries);
        return { ok: true, diaries: cloudDiaries };
      }
      return { ok: false, diaries: [] };
    } catch (e) {
      console.warn("Work diaries sync notice:", e);
      return { ok: false, error: e, diaries: [] };
    }
  };

  const syncRecords = async (scopeEmployeeId = null, preloadedDiaries = null) => {
    try {
      if (!supabase) return { ok: false };
      let query = supabase.from('attendance_records').select('id,employee_id,date,data');
      if (scopeEmployeeId) {
        query = query.eq('employee_id', scopeEmployeeId);
      }

      const [recsResult, diariesData] = await Promise.all([
        query,
        preloadedDiaries !== null
          ? Promise.resolve(preloadedDiaries)
          : supabase
              .from('work_diaries')
              .select('id,employee_id,data')
              .then(res => (res.data || []).map(row => row.data ? { ...row.data, id: row.id } : row).filter(d => d.id !== 'SYSTEM_SHIFT_POLICY'))
              .catch(() => [])
      ]);

      if (recsResult.error) {
        console.error("Sync Records Error:", recsResult.error);
        return { ok: false, error: recsResult.error };
      }

      const recs = recsResult.data;
      const allDiaries = Array.isArray(diariesData) ? diariesData : [];

      if (recs !== null) {
        const cloudMap = new Map();
        const todayIst = getISTDateString();
        const activeUser = currentUserRef.current;
        const canPersistReconciliation = activeUser?.roleType === 'ADMIN';
        const reconciledToPersist = [];

        recs.forEach(row => {
          let item = row.data ? { ...row.data, id: row.id } : row;
          if (isPrakashRecord(item)) return;

          const { changed, record: reconciledItem } = reconcileRecordWithDiaries(item, allDiaries, todayIst);
          item = reconciledItem;
          if (changed && (canPersistReconciliation || item.employeeId === activeUser?.id)) {
            reconciledToPersist.push(item);
          }

          cloudMap.set(item.id, item);
        });

        // Merge any unsynced local records (plus one-time rescue for Nov 24-30 outage window)
        try {
          const needsNovRescue = !localStorage.getItem(RESCUE_REC_KEY);
          const localRaw = localStorage.getItem('intime_records');
          const localRecs = localRaw ? JSON.parse(localRaw) : [];
          for (const localRec of localRecs) {
            if (!localRec || isPrakashRecord(localRec)) continue;
            if (scopeEmployeeId && localRec.employeeId !== scopeEmployeeId) continue;
            const rDate = toComparableDate(localRec.date || (localRec.clockInIso ? localRec.clockInIso.split('T')[0] : ''));
            const isOutageWindow = needsNovRescue && rDate >= '2026-11-24' && rDate <= '2026-11-30';
            if (localRec._pendingSync || isOutageWindow) {
              const cloudVersion = cloudMap.get(localRec.id);
              const localIsNewer = !cloudVersion || (localRec.status === 'CLOCK_OUT' && cloudVersion.status === 'CLOCK_IN');
              if (localIsNewer) {
                let recToSave = { ...localRec };
                if (typeof recToSave.capturedPhoto === 'string' && recToSave.capturedPhoto.startsWith('data:')) {
                  const res = await uploadFileResult(recToSave.capturedPhoto, 'selfies', `selfie_${recToSave.employeeId}_${recToSave.id}`);
                  if (res.uploaded && res.url) recToSave.capturedPhoto = res.url;
                }
                const ok = await saveRecordToSupabase(recToSave);
                cloudMap.set(recToSave.id, ok ? stripPendingAndLargeData(recToSave, []) : recToSave);
              }
            }
          }
          if (needsNovRescue) safeSetLocalStorage(RESCUE_REC_KEY, 'true');
        } catch (mergeErr) {}

        // Persist reconciled records quietly without blocking render
        if (reconciledToPersist.length > 0) {
          Promise.allSettled(reconciledToPersist.map(r => saveRecordToSupabase(r)));
        }

        const cloudRecs = sortRecordsDescending(Array.from(cloudMap.values()));
        setRecords(cloudRecs);
        safeSetLocalStorage('intime_records', cloudRecs);
        return { ok: true };
      }
      return { ok: false };
    } catch (e) {
      console.warn("Records sync notice:", e);
      return { ok: false, error: e };
    }
  };

  const syncPayslips = async (scopeEmployeeId = null) => {
    try {
      if (!supabase) return { ok: false };
      let query = supabase.from('payslips').select('id,employee_id,data');
      if (scopeEmployeeId) {
        query = query.eq('employee_id', scopeEmployeeId);
      }
      const { data: pays, error } = await query;
      if (error) return { ok: false, error };
      if (pays !== null) {
        const cloudMap = new Map();
        pays.forEach(row => {
          const item = row.data ? { ...row.data, id: row.id } : row;
          cloudMap.set(item.id, item);
        });
        const cloudPays = Array.from(cloudMap.values());
        setPayslips(cloudPays);
        safeSetLocalStorage('intime_payslips', cloudPays);
        return { ok: true };
      }
      return { ok: false };
    } catch (e) {
      console.warn("Payslips sync notice:", e);
      return { ok: false, error: e };
    }
  };

  const syncDocuments = async (scopeEmployeeId = null) => {
    try {
      if (!supabase) return { ok: false };
      let query = supabase.from('documents').select('id,employee_id,data');
      if (scopeEmployeeId) {
        query = query.eq('employee_id', scopeEmployeeId);
      }
      const { data: docs, error } = await query;
      if (error) return { ok: false, error };
      if (docs !== null) {
        const cloudMap = new Map();
        docs.forEach(row => {
          const item = row.data ? { ...row.data, id: row.id } : row;
          cloudMap.set(item.id, item);
        });
        const cloudDocs = Array.from(cloudMap.values());
        setDocuments(cloudDocs);
        safeSetLocalStorage('intime_documents', cloudDocs);
        return { ok: true };
      }
      return { ok: false };
    } catch (e) {
      console.warn("Documents sync notice:", e);
      return { ok: false, error: e };
    }
  };

  const syncLeaves = async (scopeEmployeeId = null) => {
    try {
      if (!supabase) return { ok: false };
      let query = supabase.from('leaves').select('id,employee_id,data');
      if (scopeEmployeeId) {
        query = query.eq('employee_id', scopeEmployeeId);
      }
      const { data: levs, error } = await query;
      if (error) return { ok: false, error };
      if (levs !== null) {
        const cloudMap = new Map();
        levs.forEach(row => {
          const item = row.data ? { ...row.data, id: row.id } : row;
          cloudMap.set(item.id, item);
        });
        const cloudLevs = Array.from(cloudMap.values());
        setLeaves(cloudLevs);
        safeSetLocalStorage('intime_leaves', cloudLevs);
        return { ok: true };
      }
      return { ok: false };
    } catch (e) {
      console.warn("Leaves sync notice:", e);
      return { ok: false, error: e };
    }
  };

  // Role-scoped, cooldown-protected cloud sync (minimizes Supabase egress)
  const syncWithSupabase = useCallback(async ({ force = false, userOverride = undefined } = {}) => {
    if (!supabase) return;

    const now = Date.now();
    if (!force && syncInFlightRef.current) {
      return syncInFlightRef.current;
    }
    if (!force && now - lastSyncTimestampRef.current < SYNC_COOLDOWN_MS) {
      return;
    }

    const activeUser = userOverride !== undefined ? userOverride : currentUserRef.current;

    const runSync = async () => {
      setIsSyncing(true);
      try {
        if (!activeUser) {
          // On login screen: only fetch employees & shift policy (skip heavy attendance/payslips/docs tables)
          const [empRes, polRes] = await Promise.all([syncEmployees(), syncShiftPolicyOnly()]);
          const firstErr = empRes?.error || polRes?.error;
          if (firstErr) {
            setSyncError(formatSyncErrorMessage(firstErr));
          } else {
            setSyncError(null);
            lastSyncTimestampRef.current = Date.now();
            setLastSyncedAt(new Date().toISOString());
          }
          return;
        }

        const scopeEmployeeId = activeUser.roleType === 'ADMIN' ? null : activeUser.id;
        // Fetch diaries once and reuse for record reconciliation (avoids duplicate work_diaries query)
        const [empRes, diaryRes, paysRes, docsRes, leavesRes] = await Promise.all([
          syncEmployees(),
          syncWorkDiaries(scopeEmployeeId),
          syncPayslips(scopeEmployeeId),
          syncDocuments(scopeEmployeeId),
          syncLeaves(scopeEmployeeId)
        ]);
        const recRes = await syncRecords(scopeEmployeeId, diaryRes?.ok ? diaryRes.diaries : null);

        const firstErr = empRes?.error || diaryRes?.error || recRes?.error || paysRes?.error || docsRes?.error || leavesRes?.error;
        if (firstErr) {
          setSyncError(formatSyncErrorMessage(firstErr));
        } else {
          setSyncError(null);
          lastSyncTimestampRef.current = Date.now();
          setLastSyncedAt(new Date().toISOString());
        }
      } finally {
        setIsSyncing(false);
        syncInFlightRef.current = null;
      }
    };

    const promise = runSync();
    syncInFlightRef.current = promise;
    return promise;
  }, []);

  // Proactive cleanup of any legacy cached entries for Prakash from localStorage
  useEffect(() => {
    try {
      const keys = ['intime_employees', 'intime_records', 'intime_work_diaries', 'intime_leaves', 'intime_payslips', 'intime_documents'];
      keys.forEach(k => {
        const raw = localStorage.getItem(k);
        if (raw && raw.toLowerCase().includes('prakash')) {
          try {
            const arr = JSON.parse(raw);
            if (Array.isArray(arr)) {
              safeSetLocalStorage(k, arr.filter(item => !isPrakashRecord(item)));
            }
          } catch (e) {}
        }
      });
      const userRaw = localStorage.getItem('intime_user');
      if (userRaw && userRaw.toLowerCase().includes('prakash')) {
        localStorage.removeItem('intime_user');
      }
    } catch (e) {}
  }, []);

  // Re-sync scoped data whenever authenticated user changes (login / logout)
  const currentUserId = currentUser?.id || null;
  const currentUserRole = currentUser?.roleType || null;
  useEffect(() => {
    syncWithSupabase({ force: true, userOverride: currentUserRef.current });
  }, [currentUserId, currentUserRole, syncWithSupabase]);

  // Supabase Realtime Incremental Synchronization (0 REST egress for live updates)
  useEffect(() => {
    const applyRealtimeChange = (payload, setter, storageKey, { isScoped = true, postProcess = null, mapRow = null } = {}) => {
      const eventType = payload?.eventType;
      const activeUser = currentUserRef.current;

      if (eventType === 'DELETE') {
        const deletedId = payload?.old?.id;
        if (!deletedId) return;
        setter(prev => {
          const next = prev.filter(item => item.id !== deletedId);
          safeSetLocalStorage(storageKey, next);
          return next;
        });
        return;
      }

      const row = payload?.new;
      if (!row) return;

      const item = mapRow ? mapRow(row) : (row.data ? { ...row.data, id: row.id } : row);
      if (!item || isPrakashRecord(item)) return;

      if (isScoped) {
        if (!activeUser) return;
        if (activeUser.roleType !== 'ADMIN' && item.employeeId !== activeUser.id) {
          return;
        }
      }

      setter(prev => {
        const exists = prev.some(x => x.id === item.id);
        const merged = exists ? prev.map(x => (x.id === item.id ? item : x)) : [item, ...prev];
        const finalList = postProcess ? postProcess(merged) : merged;
        safeSetLocalStorage(storageKey, finalList);
        return finalList;
      });
    };

    let channel = null;
    try {
      if (supabase && supabase.channel) {
        channel = supabase
          .channel('intime-realtime-channel')
          .on(
            'postgres_changes',
            { event: '*', schema: 'public', table: 'employees' },
            (payload) => {
              applyRealtimeChange(payload, setEmployees, 'intime_employees', {
                isScoped: false,
                mapRow: (row) => (row.data ? { ...row.data, id: row.id, employeeId: row.employee_id || row.data.employeeId } : row)
              });
            }
          )
          .on(
            'postgres_changes',
            { event: '*', schema: 'public', table: 'attendance_records' },
            (payload) => {
              applyRealtimeChange(payload, setRecords, 'intime_records', {
                isScoped: true,
                postProcess: sortRecordsDescending
              });
            }
          )
          .on(
            'postgres_changes',
            { event: '*', schema: 'public', table: 'payslips' },
            (payload) => {
              applyRealtimeChange(payload, setPayslips, 'intime_payslips', { isScoped: true });
            }
          )
          .on(
            'postgres_changes',
            { event: '*', schema: 'public', table: 'documents' },
            (payload) => {
              applyRealtimeChange(payload, setDocuments, 'intime_documents', { isScoped: true });
            }
          )
          .on(
            'postgres_changes',
            { event: '*', schema: 'public', table: 'leaves' },
            (payload) => {
              applyRealtimeChange(payload, setLeaves, 'intime_leaves', { isScoped: true });
            }
          )
          .on(
            'postgres_changes',
            { event: '*', schema: 'public', table: 'work_diaries' },
            (payload) => {
              const row = payload?.new;
              if (row?.id === 'SYSTEM_SHIFT_POLICY' && row.data) {
                setShiftPolicy(row.data);
                safeSetLocalStorage('intime_shift_policy', row.data);
                return;
              }
              if (payload?.old?.id === 'SYSTEM_SHIFT_POLICY') return;
              applyRealtimeChange(payload, setWorkDiaries, 'intime_work_diaries', {
                isScoped: true,
                postProcess: sortDiariesDescending
              });
            }
          )
          .subscribe((status) => {
            if (status === 'SUBSCRIBED') {
              console.log('Supabase Realtime connected: incremental live sync active');
            }
          });
      }
    } catch (err) {
      console.warn("Realtime subscription setup notice:", err);
    }

    // Cooldown-throttled re-sync when tab returns to focus (max once per 5 minutes)
    const handleVisibilityChange = () => {
      if (document.visibilityState === 'visible') {
        syncWithSupabase({ force: false });
      }
    };
    document.addEventListener('visibilitychange', handleVisibilityChange);

    // Re-sync when network reconnects (bypass cooldown only if a previous sync failed)
    const handleOnline = () => {
      syncWithSupabase({ force: !!syncErrorRef.current });
    };
    window.addEventListener('online', handleOnline);

    return () => {
      if (channel && supabase) {
        supabase.removeChannel(channel);
      }
      document.removeEventListener('visibilitychange', handleVisibilityChange);
      window.removeEventListener('online', handleOnline);
    };
  }, [syncWithSupabase]);

  // Sync to local storage safely
  useEffect(() => {
    safeSetLocalStorage('intime_employees', employees);
  }, [employees]);

  useEffect(() => {
    if (currentUser) {
      safeSetLocalStorage('intime_user', currentUser);
    } else {
      localStorage.removeItem('intime_user');
    }
  }, [currentUser]);

  useEffect(() => {
    safeSetLocalStorage('intime_records', records);
  }, [records]);

  useEffect(() => {
    safeSetLocalStorage('intime_shift_policy', shiftPolicy);
  }, [shiftPolicy]);

  useEffect(() => {
    safeSetLocalStorage('intime_payslips', payslips);
  }, [payslips]);

  useEffect(() => {
    safeSetLocalStorage('intime_documents', documents);
  }, [documents]);

  useEffect(() => {
    safeSetLocalStorage('intime_leaves', leaves);
  }, [leaves]);

  useEffect(() => {
    safeSetLocalStorage('intime_work_diaries', workDiaries);
  }, [workDiaries]);

  // Clear all data (Admin Action)
  const clearAllData = async () => {
    setEmployees([]);
    setRecords([]);
    setPayslips([]);
    setDocuments([]);
    setLeaves([]);
    setWorkDiaries([]);
    localStorage.setItem('intime_employees', JSON.stringify([]));
    localStorage.setItem('intime_records', JSON.stringify([]));
    localStorage.setItem('intime_payslips', JSON.stringify([]));
    localStorage.setItem('intime_documents', JSON.stringify([]));
    localStorage.setItem('intime_leaves', JSON.stringify([]));
    localStorage.setItem('intime_work_diaries', JSON.stringify([]));

    try {
      if (supabase) {
        await supabase.from('employees').delete().neq('id', '0');
        await supabase.from('attendance_records').delete().neq('id', '0');
        await supabase.from('payslips').delete().neq('id', '0');
        await supabase.from('documents').delete().neq('id', '0');
        await supabase.from('leaves').delete().neq('id', '0');
        await supabase.from('work_diaries').delete().neq('id', '0');
      }
    } catch (e) {
      console.warn("Clear DB notice:", e);
    }
  };

  // Login handler
  const login = (email, password, roleType = 'EMPLOYEE') => {
    const cleanEmail = (email || '').trim().toLowerCase();

    if (roleType === 'ADMIN') {
      if (cleanEmail === ADMIN_USER.email.toLowerCase() && password === ADMIN_USER.password) {
        setCurrentUser(ADMIN_USER);
        return { success: true, user: ADMIN_USER };
      }
      return { success: false, error: "Invalid Admin email or password." };
    } else {
      const found = employees.find(
        e => (e.email || '').toLowerCase() === cleanEmail
      );
      if (!found) {
        return { success: false, error: "No employee profile found with this email. Please register first." };
      }
      if (found.password !== password) {
        return { success: false, error: "Incorrect password. Please enter the password set during registration." };
      }
      setCurrentUser(found);
      return { success: true, user: found };
    }
  };

  // Register employee
  const registerEmployee = (newEmpData) => {
    const cleanEmail = (newEmpData.email || '').trim().toLowerCase();

    if (employees.some(e => (e.email || '').toLowerCase() === cleanEmail)) {
      return { success: false, error: "An account with this email address already exists." };
    }

    const fullName = newEmpData.name || `${newEmpData.firstName || ''} ${newEmpData.lastName || ''}`.trim() || 'Employee';
    const finalAvatar = newEmpData.avatar || generateInitialsAvatar(fullName);

    const newProfile = {
      id: `USR_${Date.now()}`,
      employeeId: newEmpData.employeeId || '',
      name: fullName,
      firstName: newEmpData.firstName || '',
      middleName: newEmpData.middleName || '',
      lastName: newEmpData.lastName || '',
      department: newEmpData.department || '',
      location: newEmpData.location || '',
      employmentType: newEmpData.employmentType || '',
      sourceOfHiring: newEmpData.sourceOfHiring || '',
      dateOfJoining: newEmpData.dateOfJoining || '',
      experience: newEmpData.experience || '',
      reportingManager: newEmpData.reportingManager || '',
      dob: newEmpData.dob || '',
      age: newEmpData.age || '',
      gender: newEmpData.gender || '',
      maritalStatus: newEmpData.maritalStatus || '',
      esign: newEmpData.esign || '',
      uan: newEmpData.uan || '',
      pan: newEmpData.pan || '',
      aadhar: newEmpData.aadhar || '',
      companyEmail: cleanEmail,
      personalEmail: newEmpData.personalEmail || '',
      companyPhoneNo: newEmpData.companyPhoneNo || '',
      personalPhoneNo: newEmpData.personalPhoneNo || '',
      currentAddress: newEmpData.currentAddress || '',
      permanentAddress: newEmpData.permanentAddress || '',
      contactLocation: newEmpData.contactLocation || newEmpData.location || '',
      dependentName: newEmpData.dependentName || '',
      dependentRelationship: newEmpData.dependentRelationship || '',
      dependentDob: newEmpData.dependentDob || '',
      emergencyContact: newEmpData.emergencyContact || '',
      emergencyPhoneNo: newEmpData.emergencyPhoneNo || '',
      emergencyRelationship: newEmpData.emergencyRelationship || '',
      bankName: newEmpData.bankName || '',
      accountNo: newEmpData.accountNo || '',
      accountType: newEmpData.accountType || '',
      ifscCode: newEmpData.ifscCode || '',
      branchName: newEmpData.branchName || '',
      accountHolderName: newEmpData.accountHolderName || '',
      email: cleanEmail,
      password: newEmpData.password || '',
      role: newEmpData.role || newEmpData.department || 'Employee',
      workMode: newEmpData.workMode || 'Remote',
      defaultCity: newEmpData.defaultCity || newEmpData.location || 'Bengaluru, Karnataka',
      avatar: finalAvatar,
      coordinates: { lat: 12.9716, lng: 77.5946 },
      roleType: 'EMPLOYEE'
    };

    setEmployees(prev => [...prev, newProfile]);
    setCurrentUser(newProfile);

    // Offload avatar & e-sign data URLs to Storage asynchronously before saving profile to Postgres
    (async () => {
      let updatedProfile = { ...newProfile };
      let changed = false;

      if (typeof updatedProfile.avatar === 'string' && updatedProfile.avatar.startsWith('data:image/')) {
        const res = await uploadFileResult(updatedProfile.avatar, 'avatars', `avatar_${updatedProfile.id}`);
        if (res.uploaded && res.url) {
          updatedProfile.avatar = res.url;
          changed = true;
        }
      }
      if (typeof updatedProfile.esign === 'string' && updatedProfile.esign.startsWith('data:image/')) {
        const res = await uploadFileResult(updatedProfile.esign, 'esigns', `esign_${updatedProfile.id}`);
        if (res.uploaded && res.url) {
          updatedProfile.esign = res.url;
          changed = true;
        }
      }

      if (changed) {
        setEmployees(prev => prev.map(e => (e.id === updatedProfile.id ? updatedProfile : e)));
        setCurrentUser(prev => (prev?.id === updatedProfile.id ? updatedProfile : prev));
      }
      await saveEmployeeToSupabase(updatedProfile);
    })();

    return { success: true, user: newProfile };
  };

  // Logout handler - Clears user session without auto-forcing unverified clockout
  const logout = () => {
    setCurrentUser(null);
    localStorage.removeItem('intime_user');
  };

  const todayIstDate = getISTDateString();
  const currentUserTodayRecord = currentUser ? records.find(
    r => r.employeeId === currentUser.id && r.status === 'CLOCK_IN' && r.date === todayIstDate
  ) : null;

  // Clock In Action
  const clockIn = async (workMode = 'Remote', overrideCoords = null, capturedPhoto = null, customAddress = null) => {
    if (!currentUser) return { success: false, error: "Must be logged in to clock in." };

    try {
      let coords = overrideCoords;
      let addressName = customAddress || "";

      if (!coords) {
        try {
          const geo = await getUserCoordinates();
          coords = { lat: geo.lat, lng: geo.lng };
          if (!addressName) {
            addressName = await getAddressFromCoords(geo.lat, geo.lng);
          }
        } catch (geoError) {
          console.warn("Location fallback used:", geoError.message);
          coords = currentUser.coordinates || { lat: 12.9716, lng: 77.5946 };
          if (!addressName) {
            addressName = currentUser.defaultCity + " (GPS Captured)";
          }
        }
      } else if (!addressName) {
        addressName = await getAddressFromCoords(coords.lat, coords.lng);
      }

      // Offload camera selfie image to Supabase Storage to prevent database table bloat
      let finalPhotoUrl = capturedPhoto || currentUser.avatar;
      if (capturedPhoto && typeof capturedPhoto === 'string' && capturedPhoto.startsWith('data:')) {
        try {
          finalPhotoUrl = await uploadFileToStorage(
            capturedPhoto,
            'selfies',
            `selfie_${currentUser.id}_${Date.now()}`
          );
        } catch (storageErr) {
          console.warn("Selfie storage fallback used:", storageErr);
        }
      }

      const now = new Date();
      const todayStr = getISTDateString();
      const timeString = now.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: true });
      const lateness = checkLateness(now, shiftPolicy.startTime, shiftPolicy.graceMinutes);

      const newRecord = {
        id: `REC-${Date.now()}`,
        employeeId: currentUser.id,
        employeeName: currentUser.name,
        date: todayStr,
        clockInTime: timeString,
        clockInIso: now.toISOString(),
        clockOutTime: null,
        clockOutIso: null,
        status: 'CLOCK_IN',
        latenessStatus: lateness,
        workMode: workMode,
        locationName: addressName,
        coordinates: coords,
        capturedPhoto: finalPhotoUrl,
        accuracy: 10,
        _pendingSync: true
      };

      setRecords(prev => [newRecord, ...prev]);
      saveRecordToSupabase(newRecord).then((ok) => {
        if (ok) {
          setRecords(prev => prev.map(r => (r.id === newRecord.id ? stripPendingAndLargeData(r, []) : r)));
        }
      });
      return { success: true, record: newRecord };
    } catch (err) {
      console.error("Clock in failed:", err);
      return { success: false, error: err.message };
    }
  };

  // Standalone Submit / Update Daily Work Diary (does NOT clock out or log out)
  const submitDailyWorkDiary = async (workDiaryData, targetDate = null) => {
    if (!currentUser) return { success: false, error: "Must be logged in to submit work diary." };
    if (!workDiaryData || !workDiaryData.completedTasks?.trim()) {
      return { success: false, error: "Please enter your completed action items or tasks." };
    }

    const todayIst = getISTDateString();
    const todayStr = targetDate || todayIst;

    const activeRec = records.find(r => r.employeeId === currentUser.id && (r.date === todayStr || (r.status === 'CLOCK_IN' && !targetDate)));

    const now = new Date();
    const timeString = now.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: true });
    const isoString = now.toISOString();

    const existingDiary = workDiaries.find(d => d.employeeId === currentUser.id && d.date === todayStr);

    const diaryRecord = {
      id: existingDiary ? existingDiary.id : `WDIARY-${Date.now()}`,
      employeeId: currentUser.id,
      employeeName: currentUser.name,
      date: todayStr,
      completedTasks: workDiaryData.completedTasks || '',
      keyAccomplishments: workDiaryData.keyAccomplishments || '',
      tomorrowObjectives: workDiaryData.tomorrowObjectives || '',
      shiftNotes: workDiaryData.shiftNotes || '',
      submittedAt: existingDiary?.submittedAt || timeString,
      updatedAt: timeString,
      createdAt: existingDiary?.createdAt || isoString,
      _pendingSync: true
    };

    // Update state & local storage
    const updatedDiaries = existingDiary
      ? workDiaries.map(d => d.id === existingDiary.id ? diaryRecord : d)
      : [diaryRecord, ...workDiaries];

    setWorkDiaries(sortDiariesDescending(updatedDiaries));
    safeSetLocalStorage('intime_work_diaries', updatedDiaries);

    // Update attendance record for today (or targetDate) to reflect workDiarySubmitted: true
    let updatedTargetRecord = null;
    if (activeRec) {
      const newRecords = records.map(r => {
        if (r.id === activeRec.id) {
          const updated = {
            ...r,
            workDiarySubmitted: true,
            diarySubmittedAt: timeString,
            autoClosed: false,
            _pendingSync: true
          };
          updatedTargetRecord = updated;
          return updated;
        }
        return r;
      });
      setRecords(newRecords);
      safeSetLocalStorage('intime_records', newRecords);
    }

    try {
      const [diaryOk, recOk] = await Promise.all([
        saveWorkDiaryToSupabase(diaryRecord),
        updatedTargetRecord ? saveRecordToSupabase(updatedTargetRecord) : Promise.resolve(false)
      ]);
      if (diaryOk) {
        setWorkDiaries(prev => prev.map(d => (d.id === diaryRecord.id ? stripPendingAndLargeData(d, []) : d)));
      }
      if (recOk && updatedTargetRecord) {
        setRecords(prev => prev.map(r => (r.id === updatedTargetRecord.id ? stripPendingAndLargeData(r, []) : r)));
      }
    } catch (err) {
      console.warn("Supabase persistence warning during submitDailyWorkDiary:", err);
    }

    return { success: true, diary: diaryRecord };
  };

  // Clock Out Action
  const clockOut = async (workDiaryData = null, options = {}) => {
    if (!currentUser) return { success: false, error: "Must be logged in to clock out." };

    const todayIst = getISTDateString();
    const activeRec = records.find(r => r.employeeId === currentUser.id && r.status === 'CLOCK_IN' && r.date === todayIst)
      || records.find(r => r.employeeId === currentUser.id && r.status === 'CLOCK_IN');

    if (!activeRec) {
      return { success: false, error: "No active clock-in session found." };
    }

    const now = new Date();
    const timeString = options.timeString || now.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: true });
    const isoString = options.isoString || now.toISOString();
    const todayStr = options.date || activeRec.date || todayIst;

    let savedDiaryRecord = null;
    let diarySavePromise = Promise.resolve(false);
    if (workDiaryData) {
      const existingDiary = workDiaries.find(d => d.employeeId === currentUser.id && d.date === todayStr);
      const diaryRecord = {
        id: existingDiary ? existingDiary.id : `WDIARY-${Date.now()}`,
        employeeId: currentUser.id,
        employeeName: currentUser.name,
        date: todayStr,
        completedTasks: workDiaryData.completedTasks || '',
        keyAccomplishments: workDiaryData.keyAccomplishments || '',
        tomorrowObjectives: workDiaryData.tomorrowObjectives || '',
        shiftNotes: workDiaryData.shiftNotes || '',
        submittedAt: existingDiary?.submittedAt || timeString,
        updatedAt: timeString,
        createdAt: existingDiary?.createdAt || isoString,
        _pendingSync: true
      };
      savedDiaryRecord = diaryRecord;
      const updatedDiaries = existingDiary
        ? workDiaries.map(d => d.id === existingDiary.id ? diaryRecord : d)
        : [diaryRecord, ...workDiaries];
      setWorkDiaries(sortDiariesDescending(updatedDiaries));
      safeSetLocalStorage('intime_work_diaries', updatedDiaries);
      diarySavePromise = saveWorkDiaryToSupabase(diaryRecord);
    }

    const hasDiary = !!workDiaryData || !!activeRec.workDiarySubmitted || workDiaries.some(d => d.employeeId === currentUser.id && d.date === todayStr);

    let updatedTargetRecord = null;
    const newRecords = records.map(r => {
      if (r.id === activeRec.id) {
        const updated = {
          ...r,
          clockOutTime: timeString,
          clockOutIso: isoString,
          status: 'CLOCK_OUT',
          workDiarySubmitted: hasDiary,
          autoClosed: !!options.autoClosed,
          isEarlyClockOut: !!options.isEarlyClockOut,
          _pendingSync: true
        };
        updatedTargetRecord = updated;
        return updated;
      }
      return r;
    });

    setRecords(newRecords);
    safeSetLocalStorage('intime_records', newRecords);

    // Guaranteed persistence: Await Supabase writes before completing clockOut
    try {
      const [diaryOk, recOk] = await Promise.all([
        diarySavePromise,
        updatedTargetRecord ? saveRecordToSupabase(updatedTargetRecord) : Promise.resolve(false)
      ]);
      if (diaryOk && savedDiaryRecord) {
        setWorkDiaries(prev => prev.map(d => (d.id === savedDiaryRecord.id ? stripPendingAndLargeData(d, []) : d)));
      }
      if (recOk && updatedTargetRecord) {
        setRecords(prev => prev.map(r => (r.id === updatedTargetRecord.id ? stripPendingAndLargeData(r, []) : r)));
      }
    } catch (err) {
      console.warn("Supabase persistence warning during clockOut:", err);
    }

    return { success: true };
  };

  // Declare Overtime for Active Shift
  const declareOvertime = async (overtimeRange, isOvertime = true) => {
    if (!currentUser) return { success: false, error: "Must be logged in to declare overtime." };

    const todayIst = getISTDateString();
    const activeRec = records.find(r => r.employeeId === currentUser.id && r.status === 'CLOCK_IN' && r.date === todayIst)
      || records.find(r => r.employeeId === currentUser.id && r.status === 'CLOCK_IN');

    if (!activeRec) {
      return { success: false, error: "No active clock-in session found." };
    }

    const updatedRec = {
      ...activeRec,
      isOvertime: isOvertime,
      overtimeRange: isOvertime ? overtimeRange : null,
      overtimeDeclaredAt: isOvertime ? new Date().toISOString() : null
    };

    const newRecords = records.map(r => r.id === activeRec.id ? updatedRec : r);
    setRecords(newRecords);
    safeSetLocalStorage('intime_records', newRecords);

    try {
      await saveRecordToSupabase(updatedRec);
    } catch (e) {
      console.warn("Overtime Supabase save warning:", e);
    }

    return { success: true, record: updatedRec };
  };

  // Payslip Management with Storage Integration
  const uploadPayslip = async (payslipData) => {
    let cloudFileUrl = payslipData.fileData || null;

    if (payslipData.file || (payslipData.fileData && payslipData.fileData.startsWith('data:'))) {
      const uploadRes = await uploadFileResult(
        payslipData.file || payslipData.fileData,
        'payslips',
        payslipData.fileName || `Payslip_${payslipData.month}_${payslipData.employeeName}`
      );
      cloudFileUrl = uploadRes.url;
      if (!uploadRes.uploaded && typeof cloudFileUrl === 'string' && cloudFileUrl.startsWith('data:') && cloudFileUrl.length > MAX_INLINE_DATA_URL_LEN) {
        setSyncError('Cloud Storage upload failed; large payslip file was not embedded in the database to protect egress quota.');
      }
    }

    const newPayslip = {
      id: `PAY-${Date.now()}`,
      employeeId: payslipData.employeeId,
      employeeName: payslipData.employeeName,
      month: payslipData.month || 'August 2026',
      basicPay: payslipData.basicPay || 60000,
      allowances: payslipData.allowances || 15000,
      deductions: payslipData.deductions || 5000,
      netSalary: (Number(payslipData.basicPay || 60000) + Number(payslipData.allowances || 15000)) - Number(payslipData.deductions || 5000),
      issueDate: new Date().toLocaleDateString(),
      fileName: payslipData.fileName || `Payslip_${payslipData.month}_${payslipData.employeeName}.pdf`,
      fileData: cloudFileUrl
    };
    setPayslips(prev => [newPayslip, ...prev]);
    savePayslipToSupabase(newPayslip);
    return { success: true, payslip: newPayslip };
  };

  const deletePayslip = async (id) => {
    const target = payslips.find(p => p.id === id);
    if (target && target.fileData) {
      deleteFileFromStorage(target.fileData);
    }
    setPayslips(prev => prev.filter(p => p.id !== id));
    try {
      if (supabase) await supabase.from('payslips').delete().eq('id', id);
    } catch (e) {
      console.warn("Delete payslip notice:", e);
    }
  };

  // Document Management with Storage Integration
  const uploadDocument = async (docData) => {
    let cloudFileUrl = docData.fileData || null;

    if (docData.file || (docData.fileData && docData.fileData.startsWith('data:'))) {
      const uploadRes = await uploadFileResult(
        docData.file || docData.fileData,
        'documents',
        docData.fileName || docData.title
      );
      cloudFileUrl = uploadRes.url;
      if (!uploadRes.uploaded && typeof cloudFileUrl === 'string' && cloudFileUrl.startsWith('data:') && cloudFileUrl.length > MAX_INLINE_DATA_URL_LEN) {
        setSyncError('Cloud Storage upload failed; large document file was not embedded in the database to protect egress quota.');
      }
    }

    const newDoc = {
      id: `DOC-${Date.now()}`,
      employeeId: currentUser.id,
      employeeName: currentUser.name,
      title: docData.title,
      category: docData.category || 'Identity Proof',
      fileName: docData.fileName,
      fileType: docData.fileType || 'application/pdf',
      fileSize: docData.fileSize || '1.2 MB',
      fileData: cloudFileUrl,
      uploadDate: new Date().toLocaleDateString(),
      status: 'Verified'
    };
    setDocuments(prev => [newDoc, ...prev]);
    saveDocumentToSupabase(newDoc);
    return { success: true, document: newDoc };
  };

  const deleteDocument = async (id) => {
    const target = documents.find(d => d.id === id);
    if (target && target.fileData) {
      deleteFileFromStorage(target.fileData);
    }
    setDocuments(prev => prev.filter(d => d.id !== id));
    try {
      if (supabase) await supabase.from('documents').delete().eq('id', id);
    } catch (e) {
      console.warn("Delete doc notice:", e);
    }
  };

  // Leave Management
  const applyLeave = (leaveData) => {
    const newLeave = {
      id: `LEV-${Date.now()}`,
      employeeId: currentUser.id,
      employeeName: currentUser.name,
      type: leaveData.type || 'Casual Leave',
      startDate: leaveData.startDate,
      endDate: leaveData.endDate,
      days: leaveData.days || 1,
      reason: leaveData.reason,
      status: 'PENDING',
      appliedOn: new Date().toLocaleDateString()
    };
    setLeaves(prev => [newLeave, ...prev]);
    saveLeaveToSupabase(newLeave);
    return { success: true, leave: newLeave };
  };

  const updateLeaveStatus = (leaveId, newStatus, adminNote = '') => {
    setLeaves(prev => prev.map(l => {
      if (l.id === leaveId) {
        const updated = { ...l, status: newStatus, adminNote };
        saveLeaveToSupabase(updated);
        return updated;
      }
      return l;
    }));
  };

  // Permanent Delete Employee Account across Cloud Database & Local Storage
  const deleteEmployeeAccount = async (employeeId) => {
    const targetEmp = employees.find(e => e.id === employeeId || e.employeeId === employeeId || e.email === employeeId);
    const empId = targetEmp?.id || employeeId;
    const empCustomId = targetEmp?.employeeId;
    const empEmail = targetEmp?.email;

    const isMatch = (val) => {
      if (!val) return false;
      return val === empId || val === empCustomId || val === empEmail;
    };

    // 1. Remove from React State immediately
    setEmployees(prev => prev.filter(e => !isMatch(e.id) && !isMatch(e.employeeId) && !isMatch(e.email)));
    setRecords(prev => prev.filter(r => !isMatch(r.employeeId)));
    setPayslips(prev => prev.filter(p => !isMatch(p.employeeId)));
    setDocuments(prev => prev.filter(d => !isMatch(d.employeeId)));
    setLeaves(prev => prev.filter(l => !isMatch(l.employeeId)));
    setWorkDiaries(prev => prev.filter(w => !isMatch(w.employeeId)));

    // 2. Immediately purge from localStorage cache so sync won't pick up stale entries
    const updatedEmployees = employees.filter(e => !isMatch(e.id) && !isMatch(e.employeeId) && !isMatch(e.email));
    safeSetLocalStorage('intime_employees', updatedEmployees);

    // 3. If currently logged in user is deleted, log them out
    if (currentUser && isMatch(currentUser.id || currentUser.employeeId || currentUser.email)) {
      setCurrentUser(null);
      localStorage.removeItem('intime_user');
    }

    // 4. Permanently delete from Supabase across all database tables
    try {
      if (supabase) {
        if (empId) await supabase.from('employees').delete().eq('id', empId);
        if (empEmail) await supabase.from('employees').delete().eq('email', empEmail);
        if (empCustomId) await supabase.from('employees').delete().eq('employee_id', empCustomId);

        const keysToDelete = [empId, empCustomId, empEmail].filter(Boolean);
        for (const k of keysToDelete) {
          await supabase.from('attendance_records').delete().eq('employee_id', k);
          await supabase.from('payslips').delete().eq('employee_id', k);
          await supabase.from('documents').delete().eq('employee_id', k);
          await supabase.from('leaves').delete().eq('employee_id', k);
          await supabase.from('work_diaries').delete().eq('employee_id', k);
        }
      }
    } catch (e) {
      console.warn("Delete employee error:", e);
    }
    return { success: true };
  };

  // Delete only a single specific attendance log record
  const deleteAttendanceRecord = async (recordId) => {
    try {
      setRecords(prev => {
        const updated = prev.filter(r => r.id !== recordId);
        safeSetLocalStorage('intime_records', updated);
        return updated;
      });
      if (supabase) {
        const { error } = await supabase.from('attendance_records').delete().eq('id', recordId);
        if (error) {
          console.error("Error deleting attendance record from Supabase:", error);
          setSyncError(formatSyncErrorMessage(error));
        }
      }
    } catch (e) {
      console.warn("Delete attendance record error:", e);
    }
    return { success: true };
  };

  // Delete only a single specific work diary entry (Admin bin action)
  const deleteWorkDiary = async (diaryId) => {
    try {
      const targetDiary = workDiaries.find(d => d.id === diaryId);
      setWorkDiaries(prev => {
        const updated = prev.filter(d => d.id !== diaryId);
        safeSetLocalStorage('intime_work_diaries', updated);
        return updated;
      });

      if (targetDiary) {
        // Also update any attendance record associated with this employee & date
        setRecords(prev => {
          let hasChange = false;
          const updated = prev.map(r => {
            const rDate = r.date || (r.clockInIso && r.clockInIso.split('T')[0]);
            if (r.employeeId === targetDiary.employeeId && rDate === targetDiary.date) {
              hasChange = true;
              return {
                ...r,
                workDiarySubmitted: false
              };
            }
            return r;
          });
          if (hasChange) {
            safeSetLocalStorage('intime_records', updated);
          }
          return updated;
        });
      }

      if (supabase) {
        const { error } = await supabase.from('work_diaries').delete().eq('id', diaryId);
        if (error) console.error("Error deleting work diary from Supabase:", error);
      }
    } catch (e) {
      console.warn("Delete work diary error:", e);
    }
    return { success: true };
  };

  // Modal control state for employee profile modal
  const [showProfileModal, setShowProfileModal] = useState(false);

  const refreshSync = useCallback(() => syncWithSupabase({ force: true }), [syncWithSupabase]);
  const clearSyncError = useCallback(() => setSyncError(null), []);

  return (
    <AttendanceContext.Provider
      value={{
        theme,
        toggleTheme,
        currentUser,
        employees,
        records,
        shiftPolicy,
        setShiftPolicy: updateShiftPolicy,
        updateShiftPolicy,
        currentUserTodayRecord,
        payslips,
        documents,
        leaves,
        workDiaries,
        showProfileModal,
        setShowProfileModal,
        syncError,
        isSyncing,
        lastSyncedAt,
        refreshSync,
        clearSyncError,
        login,
        registerEmployee,
        logout,
        clearAllData,
        deleteEmployeeAccount,
        deleteAttendanceRecord,
        deleteWorkDiary,
        clockIn,
        clockOut,
        submitDailyWorkDiary,
        uploadPayslip,
        deletePayslip,
        uploadDocument,
        deleteDocument,
        applyLeave,
        updateLeaveStatus,
        declareOvertime
      }}
    >
      {children}
    </AttendanceContext.Provider>
  );
};

export const useAttendance = () => {
  const context = useContext(AttendanceContext);
  if (!context) {
    throw new Error('useAttendance must be used within an AttendanceProvider');
  }
  return context;
};
