import React from 'react';
import { AttendanceProvider, useAttendance } from './context/AttendanceContext';
import Header from './components/Header';
import AuthView from './components/AuthView';
import EmployeeDashboard from './components/EmployeeDashboard';
import AdminDashboard from './components/AdminDashboard';
import { AlertTriangle, RefreshCw, X } from 'lucide-react';

function SyncErrorBanner() {
  const { currentUser, syncError, isSyncing, refreshSync, clearSyncError } = useAttendance();
  if (!currentUser || !syncError) return null;

  return (
    <div
      style={{
        background: 'rgba(239, 68, 68, 0.12)',
        borderBottom: '1px solid rgba(239, 68, 68, 0.35)',
        color: '#b91c1c',
        padding: '0.65rem 1.25rem',
        display: 'flex',
        flexWrap: 'wrap',
        alignItems: 'center',
        justifyContent: 'space-between',
        gap: '0.75rem',
        fontSize: '0.85rem',
        fontWeight: 600
      }}
    >
      <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem' }}>
        <AlertTriangle size={16} style={{ flexShrink: 0 }} />
        <span>{syncError}</span>
      </div>
      <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem' }}>
        <button
          type="button"
          onClick={refreshSync}
          disabled={isSyncing}
          style={{
            background: '#dc2626',
            color: '#ffffff',
            border: 'none',
            borderRadius: '6px',
            padding: '0.3rem 0.7rem',
            fontSize: '0.78rem',
            fontWeight: 700,
            cursor: isSyncing ? 'wait' : 'pointer',
            display: 'inline-flex',
            alignItems: 'center',
            gap: '0.35rem'
          }}
        >
          <RefreshCw size={13} />
          <span>{isSyncing ? 'Syncing...' : 'Retry Sync'}</span>
        </button>
        <button
          type="button"
          onClick={clearSyncError}
          title="Dismiss"
          style={{
            background: 'transparent',
            border: 'none',
            color: '#b91c1c',
            cursor: 'pointer',
            padding: '0.2rem',
            display: 'inline-flex',
            alignItems: 'center'
          }}
        >
          <X size={15} />
        </button>
      </div>
    </div>
  );
}

function MainContent() {
  const { currentUser } = useAttendance();

  // 1. If not authenticated, show Login & Registration Portal
  if (!currentUser) {
    return <AuthView />;
  }

  // 2. If logged in as Admin, show Admin Dashboard
  if (currentUser.roleType === 'ADMIN') {
    return (
      <main className="main-container">
        <AdminDashboard />
      </main>
    );
  }

  // 3. If logged in as Employee (Shambhavi, Priyanka, etc.), show Employee Dashboard
  return (
    <main className="main-container">
      <EmployeeDashboard />
    </main>
  );
}

export default function App() {
  return (
    <AttendanceProvider>
      <div style={{ minHeight: '100vh', display: 'flex', flexDirection: 'column' }}>
        <Header />
        <SyncErrorBanner />
        <MainContent />
      </div>
    </AttendanceProvider>
  );
}
