import { useState, useEffect } from 'react';
import Icon from './Icon';
import { useFiles } from '../context/useFiles';

function formatBytes(bytes) {
  if (!bytes || bytes === 0) return '0 B';
  const k = 1024;
  const sizes = ['B', 'KB', 'MB', 'GB', 'TB'];
  const i = Math.floor(Math.log(bytes) / Math.log(k));
  return parseFloat((bytes / Math.pow(k, i)).toFixed(1)) + ' ' + sizes[i];
}

export default function SmartOrganizeModal({ isOpen, onClose, currentFolderId = 'root', currentFolderName = 'Root Drive' }) {
  const { getOrganizePlan, executeOrganize } = useFiles();
  const [strategy, setStrategy] = useState('by-type');
  const [loadingPlan, setLoadingPlan] = useState(false);
  const [executing, setExecuting] = useState(false);
  const [plan, setPlan] = useState(null);
  const [message, setMessage] = useState(null);

  useEffect(() => {
    if (isOpen) {
      loadPlan(strategy);
    } else {
      setPlan(null);
      setMessage(null);
    }
  }, [isOpen, currentFolderId]);

  async function loadPlan(strat = strategy) {
    setLoadingPlan(true);
    setMessage(null);
    try {
      const res = await getOrganizePlan({ folderId: currentFolderId, strategy: strat });
      setPlan(res);
    } catch (err) {
      setMessage({ type: 'error', text: err.message || 'Failed to preview organize plan' });
    } finally {
      setLoadingPlan(false);
    }
  }

  function handleStrategyChange(newStrat) {
    setStrategy(newStrat);
    loadPlan(newStrat);
  }

  async function handleExecute() {
    if (!plan || plan.totalFiles === 0) return;
    setExecuting(true);
    setMessage(null);
    try {
      const res = await executeOrganize({ folderId: currentFolderId, strategy });
      setMessage({ type: 'success', text: res.message || 'Drive organized successfully!' });
      // Reload plan to show clean state
      setTimeout(() => {
        loadPlan(strategy);
      }, 1000);
    } catch (err) {
      setMessage({ type: 'error', text: err.message || 'Failed to execute organize plan' });
    } finally {
      setExecuting(false);
    }
  }

  if (!isOpen) return null;

  return (
    <div
      style={{
        position: 'fixed',
        inset: 0,
        backgroundColor: 'rgba(30, 32, 28, 0.45)',
        backdropFilter: 'blur(4px)',
        zIndex: 1050,
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        padding: '16px',
      }}
      onClick={onClose}
    >
      <div
        style={{
          background: '#FFFFFF',
          borderRadius: '14px',
          width: '100%',
          maxWidth: '720px',
          maxHeight: '85vh',
          display: 'flex',
          flexDirection: 'column',
          boxShadow: '0 24px 60px rgba(0, 0, 0, 0.18)',
          border: '1px solid #DEDACD',
          overflow: 'hidden',
          animation: 'fadeInScale 0.2s cubic-bezier(0.16, 1, 0.3, 1)',
        }}
        onClick={(e) => e.stopPropagation()}
      >
        {/* Header */}
        <div
          style={{
            padding: '18px 24px',
            borderBottom: '1px solid #EDE9DE',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            background: '#FAF8F5',
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: '12px' }}>
            <div
              style={{
                width: '38px',
                height: '38px',
                borderRadius: '10px',
                background: '#EBF2ED',
                color: '#3F6B4F',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
              }}
            >
              <Icon name="sparkles" size={20} />
            </div>
            <div>
              <h2 style={{ fontSize: '17px', fontWeight: 700, color: '#2B2A26', margin: 0 }}>
                Smart Drive Auto-Organizer
              </h2>
              <p style={{ fontSize: '12.5px', color: '#737067', margin: 0 }}>
                Inspects loose files, generates a plan preview, and organizes without collisions
              </p>
            </div>
          </div>
          <button
            onClick={onClose}
            style={{
              background: 'transparent',
              border: 'none',
              cursor: 'pointer',
              color: '#8C897E',
              padding: '6px',
              borderRadius: '6px',
            }}
          >
            <Icon name="x" size={18} />
          </button>
        </div>

        {/* Message Banner */}
        {message && (
          <div
            style={{
              padding: '10px 24px',
              background: message.type === 'success' ? '#EDF7EE' : '#FDEEEE',
              color: message.type === 'success' ? '#2E6930' : '#C53030',
              fontSize: '13px',
              display: 'flex',
              alignItems: 'center',
              gap: '8px',
              borderBottom: '1px solid #EDE9DE',
            }}
          >
            <Icon name={message.type === 'success' ? 'check' : 'alert'} size={15} />
            <span>{message.text}</span>
          </div>
        )}

        {/* Strategy Selector & Controls */}
        <div
          style={{
            padding: '14px 24px',
            background: '#FFFFFF',
            borderBottom: '1px solid #EDE9DE',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: '12px',
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
            <span style={{ fontSize: '12px', fontWeight: 600, color: '#5C5A52' }}>Strategy:</span>
            <div style={{ display: 'inline-flex', background: '#F4F1EA', padding: '3px', borderRadius: '7px' }}>
              <button
                type="button"
                onClick={() => handleStrategyChange('by-type')}
                style={{
                  padding: '5px 12px',
                  border: 'none',
                  borderRadius: '5px',
                  background: strategy === 'by-type' ? '#FFFFFF' : 'transparent',
                  color: strategy === 'by-type' ? '#2B2A26' : '#737067',
                  fontWeight: strategy === 'by-type' ? 600 : 500,
                  fontSize: '12px',
                  cursor: 'pointer',
                  boxShadow: strategy === 'by-type' ? '0 1px 3px rgba(0,0,0,0.08)' : 'none',
                }}
              >
                Categorize by Type
              </button>
              <button
                type="button"
                onClick={() => handleStrategyChange('by-date')}
                style={{
                  padding: '5px 12px',
                  border: 'none',
                  borderRadius: '5px',
                  background: strategy === 'by-date' ? '#FFFFFF' : 'transparent',
                  color: strategy === 'by-date' ? '#2B2A26' : '#737067',
                  fontWeight: strategy === 'by-date' ? 600 : 500,
                  fontSize: '12px',
                  cursor: 'pointer',
                  boxShadow: strategy === 'by-date' ? '0 1px 3px rgba(0,0,0,0.08)' : 'none',
                }}
              >
                Sort by Date (YYYY-MM)
              </button>
            </div>
          </div>

          <div style={{ fontSize: '12.5px', color: '#737067' }}>
            Target: <strong>{currentFolderName}</strong>
          </div>
        </div>

        {/* Content Body: Blueprint Preview */}
        <div style={{ flex: 1, overflowY: 'auto', padding: '20px 24px' }}>
          {loadingPlan ? (
            <div style={{ textAlign: 'center', padding: '48px 0', color: '#8C897E' }}>
              <div style={{ marginBottom: '10px', display: 'flex', justifyContent: 'center' }}>
                <Icon name="refresh" size={28} className="spin" />
              </div>
              <p style={{ margin: 0, fontSize: '14px', fontWeight: 500 }}>Generating organization plan…</p>
            </div>
          ) : !plan || plan.totalFiles === 0 ? (
            <div style={{ textAlign: 'center', padding: '48px 0' }}>
              <div
                style={{
                  width: '56px',
                  height: '56px',
                  borderRadius: '50%',
                  background: '#EBF2ED',
                  color: '#3F6B4F',
                  display: 'inline-flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  marginBottom: '14px',
                }}
              >
                <Icon name="check" size={28} />
              </div>
              <h3 style={{ fontSize: '16px', fontWeight: 600, color: '#2B2A26', margin: '0 0 6px 0' }}>
                Folder Is Already Organized!
              </h3>
              <p style={{ fontSize: '13.5px', color: '#737067', margin: 0, maxWidth: '380px', marginInline: 'auto' }}>
                There are no loose files in &ldquo;{currentFolderName}&rdquo; requiring organization.
              </p>
            </div>
          ) : (
            <div>
              {/* Summary Bar */}
              <div
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  marginBottom: '16px',
                  padding: '10px 14px',
                  borderRadius: '8px',
                  background: '#F8F6F0',
                  border: '1px solid #EDE9DE',
                }}
              >
                <div style={{ fontSize: '13px', color: '#2B2A26' }}>
                  <strong>Proposed Blueprint:</strong> Moving <strong>{plan.totalFiles}</strong> loose file(s) ({formatBytes(plan.totalSize)}) into <strong>{plan.buckets.length}</strong> target folder(s).
                </div>
                <div style={{ fontSize: '11.5px', color: '#3F6B4F', fontWeight: 600, display: 'flex', alignItems: 'center', gap: '4px' }}>
                  <Icon name="shield" size={14} />
                  <span>Collision-safe</span>
                </div>
              </div>

              {/* Bucket list */}
              <div style={{ display: 'flex', flexDirection: 'column', gap: '12px' }}>
                {plan.buckets.map((b) => (
                  <div
                    key={b.name}
                    style={{
                      border: '1px solid #EDE9DE',
                      borderRadius: '8px',
                      background: '#FFFFFF',
                      overflow: 'hidden',
                    }}
                  >
                    <div
                      style={{
                        padding: '10px 14px',
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'space-between',
                        background: '#FAF8F5',
                        borderBottom: '1px solid #EDE9DE',
                      }}
                    >
                      <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                        <Icon name="folder" size={17} style={{ color: '#3F6B4F' }} />
                        <span style={{ fontSize: '13.5px', fontWeight: 600, color: '#2B2A26' }}>
                          📁 {b.name}/
                        </span>
                      </div>
                      <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                        <span style={{ fontSize: '12px', color: '#737067' }}>{b.count} files</span>
                        <span
                          style={{
                            fontSize: '11px',
                            fontWeight: 600,
                            padding: '2px 7px',
                            borderRadius: '4px',
                            background: '#EBF2ED',
                            color: '#3F6B4F',
                          }}
                        >
                          {b.sizeFormatted}
                        </span>
                      </div>
                    </div>

                    <div style={{ padding: '8px 14px', maxHeight: '110px', overflowY: 'auto' }}>
                      <div style={{ display: 'flex', flexWrap: 'wrap', gap: '6px' }}>
                        {b.files.map((file) => (
                          <div
                            key={file.id}
                            style={{
                              fontSize: '11.5px',
                              padding: '3px 8px',
                              borderRadius: '4px',
                              background: '#F5F3ED',
                              color: '#2B2A26',
                              display: 'inline-flex',
                              alignItems: 'center',
                              gap: '6px',
                            }}
                          >
                            <span>{file.name}</span>
                            <span style={{ color: '#8C897E' }}>({formatBytes(file.size)})</span>
                          </div>
                        ))}
                      </div>
                    </div>
                  </div>
                ))}
              </div>
            </div>
          )}
        </div>

        {/* Footer */}
        <div
          style={{
            padding: '14px 24px',
            borderTop: '1px solid #EDE9DE',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            background: '#FAF8F5',
          }}
        >
          <span style={{ fontSize: '12px', color: '#8C897E' }}>
            Zero data loss &bull; Automatic numbering for duplicates (e.g. file (1).pdf)
          </span>

          <div style={{ display: 'flex', gap: '10px' }}>
            <button
              onClick={onClose}
              style={{
                padding: '7px 16px',
                borderRadius: '6px',
                border: '1px solid #DEDACD',
                background: '#FFFFFF',
                color: '#2B2A26',
                fontSize: '13px',
                cursor: 'pointer',
                fontWeight: 500,
              }}
            >
              Cancel
            </button>

            {plan && plan.totalFiles > 0 && (
              <button
                onClick={handleExecute}
                disabled={executing || loadingPlan}
                style={{
                  padding: '7px 18px',
                  borderRadius: '6px',
                  border: 'none',
                  background: '#3F6B4F',
                  color: '#FFFFFF',
                  fontWeight: 600,
                  fontSize: '13px',
                  cursor: executing ? 'not-allowed' : 'pointer',
                  display: 'flex',
                  alignItems: 'center',
                  gap: '6px',
                  boxShadow: '0 2px 6px rgba(63, 107, 79, 0.25)',
                }}
              >
                <Icon name="check" size={15} />
                <span>{executing ? 'Organizing…' : 'Execute Plan'}</span>
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
