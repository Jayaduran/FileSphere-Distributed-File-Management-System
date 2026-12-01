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

export default function DuplicatesModal({ isOpen, onClose }) {
  const { fetchDuplicates, cleanupDuplicates } = useFiles();
  const [loading, setLoading] = useState(false);
  const [cleaning, setCleaning] = useState(false);
  const [data, setData] = useState({ groups: [], totalDuplicateFiles: 0, totalReclaimableBytes: 0 });
  const [keepStrategy, setKeepStrategy] = useState('oldest');
  const [deleteMode, setDeleteMode] = useState('trash');
  const [expandedGroup, setExpandedGroup] = useState(null);
  const [message, setMessage] = useState(null);

  useEffect(() => {
    if (isOpen) {
      loadDuplicates();
    } else {
      setData({ groups: [], totalDuplicateFiles: 0, totalReclaimableBytes: 0 });
      setMessage(null);
    }
  }, [isOpen]);

  async function loadDuplicates() {
    setLoading(true);
    setMessage(null);
    try {
      const res = await fetchDuplicates();
      setData(res || { groups: [], totalDuplicateFiles: 0, totalReclaimableBytes: 0 });
    } catch (err) {
      setMessage({ type: 'error', text: err.message || 'Failed to scan duplicates' });
    } finally {
      setLoading(false);
    }
  }

  async function handleCleanAll() {
    if (data.totalDuplicateFiles === 0) return;
    setCleaning(true);
    setMessage(null);
    try {
      const res = await cleanupDuplicates({ keep: keepStrategy, mode: deleteMode });
      setMessage({ type: 'success', text: res.message || 'Duplicates cleaned up successfully!' });
      // Reload duplicate list
      await loadDuplicates();
    } catch (err) {
      setMessage({ type: 'error', text: err.message || 'Failed to clean duplicates' });
    } finally {
      setCleaning(false);
    }
  }

  async function handleRemoveSingleFile(fileId) {
    setCleaning(true);
    try {
      const res = await cleanupDuplicates({ fileIds: [fileId], mode: deleteMode });
      setMessage({ type: 'success', text: res.message || 'File removed' });
      await loadDuplicates();
    } catch (err) {
      setMessage({ type: 'error', text: err.message || 'Failed to remove file' });
    } finally {
      setCleaning(false);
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
          maxWidth: '740px',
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
              <Icon name="layers" size={20} />
            </div>
            <div>
              <h2 style={{ fontSize: '17px', fontWeight: 700, color: '#2B2A26', margin: 0 }}>
                Duplicate Finder & Quota Cleaner
              </h2>
              <p style={{ fontSize: '12.5px', color: '#737067', margin: 0 }}>
                Identifies identical file byte streams (SHA-256) to reclaim wasted disk quota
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

        {/* Stat Summary & Action Bar */}
        <div
          style={{
            padding: '14px 24px',
            background: '#FFFFFF',
            borderBottom: '1px solid #EDE9DE',
            display: 'flex',
            flexWrap: 'wrap',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: '12px',
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: '16px' }}>
            <div>
              <span style={{ fontSize: '11px', textTransform: 'uppercase', color: '#8C897E', fontWeight: 600 }}>
                Reclaimable Space
              </span>
              <div style={{ fontSize: '19px', fontWeight: 800, color: data.totalReclaimableBytes > 0 ? '#3F6B4F' : '#2B2A26' }}>
                {formatBytes(data.totalReclaimableBytes)}
              </div>
            </div>
            <div style={{ height: '28px', width: '1px', background: '#EDE9DE' }} />
            <div>
              <span style={{ fontSize: '11px', textTransform: 'uppercase', color: '#8C897E', fontWeight: 600 }}>
                Redundant Files
              </span>
              <div style={{ fontSize: '19px', fontWeight: 700, color: '#2B2A26' }}>
                {data.totalDuplicateFiles} <span style={{ fontSize: '13px', fontWeight: 400, color: '#737067' }}>in {data.groups?.length || 0} groups</span>
              </div>
            </div>
          </div>

          {data.totalDuplicateFiles > 0 && (
            <div style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
              <select
                value={keepStrategy}
                onChange={(e) => setKeepStrategy(e.target.value)}
                style={{
                  padding: '7px 10px',
                  borderRadius: '6px',
                  border: '1px solid #DEDACD',
                  fontSize: '12.5px',
                  color: '#2B2A26',
                  background: '#FBF9F5',
                  cursor: 'pointer',
                }}
              >
                <option value="oldest">Keep Oldest Copy</option>
                <option value="newest">Keep Newest Copy</option>
              </select>

              <select
                value={deleteMode}
                onChange={(e) => setDeleteMode(e.target.value)}
                style={{
                  padding: '7px 10px',
                  borderRadius: '6px',
                  border: '1px solid #DEDACD',
                  fontSize: '12.5px',
                  color: '#2B2A26',
                  background: '#FBF9F5',
                  cursor: 'pointer',
                }}
              >
                <option value="trash">Move to Trash (Safe)</option>
                <option value="permanent">Delete Permanently</option>
              </select>

              <button
                onClick={handleCleanAll}
                disabled={cleaning || loading}
                style={{
                  padding: '8px 16px',
                  borderRadius: '7px',
                  border: 'none',
                  background: '#3F6B4F',
                  color: '#FFFFFF',
                  fontWeight: 600,
                  fontSize: '13px',
                  cursor: cleaning ? 'not-allowed' : 'pointer',
                  display: 'flex',
                  alignItems: 'center',
                  gap: '6px',
                  boxShadow: '0 2px 6px rgba(63, 107, 79, 0.25)',
                }}
              >
                <Icon name="trash" size={14} />
                <span>{cleaning ? 'Cleaning…' : 'Clean All Duplicates'}</span>
              </button>
            </div>
          )}
        </div>

        {/* Content Body */}
        <div style={{ flex: 1, overflowY: 'auto', padding: '16px 24px' }}>
          {loading ? (
            <div style={{ textAlign: 'center', padding: '48px 0', color: '#8C897E' }}>
              <div style={{ marginBottom: '10px', display: 'flex', justifyContent: 'center' }}>
                <Icon name="refresh" size={28} className="spin" />
              </div>
              <p style={{ margin: 0, fontSize: '14px', fontWeight: 500 }}>Scanning file content hashes…</p>
            </div>
          ) : data.groups?.length === 0 ? (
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
                No Duplicate Files Found!
              </h3>
              <p style={{ fontSize: '13.5px', color: '#737067', margin: 0, maxWidth: '400px', marginInline: 'auto' }}>
                Your drive is cleanly deduplicated. All files have distinct content digests and zero wasted quota.
              </p>
            </div>
          ) : (
            <div style={{ display: 'flex', flexDirection: 'column', gap: '10px' }}>
              {data.groups.map((grp) => {
                const isExpanded = expandedGroup === grp.contentHash;
                return (
                  <div
                    key={grp.contentHash}
                    style={{
                      border: '1px solid #EDE9DE',
                      borderRadius: '8px',
                      background: '#FFFFFF',
                      overflow: 'hidden',
                      transition: 'border-color 0.15s ease',
                    }}
                  >
                    <div
                      onClick={() => setExpandedGroup(isExpanded ? null : grp.contentHash)}
                      style={{
                        padding: '12px 16px',
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'space-between',
                        cursor: 'pointer',
                        background: isExpanded ? '#FAF8F5' : '#FFFFFF',
                      }}
                    >
                      <div style={{ display: 'flex', alignItems: 'center', gap: '10px', minWidth: 0 }}>
                        <Icon name="file" size={17} style={{ color: '#3F6B4F', flexShrink: 0 }} />
                        <div style={{ minWidth: 0 }}>
                          <div
                            style={{
                              fontSize: '13.5px',
                              fontWeight: 600,
                              color: '#2B2A26',
                              whiteSpace: 'nowrap',
                              overflow: 'hidden',
                              textOverflow: 'ellipsis',
                              maxWidth: '380px',
                            }}
                          >
                            {grp.fileName}
                          </div>
                          <div style={{ fontSize: '11.5px', color: '#8C897E' }}>
                            {formatBytes(grp.size)} each &bull; {grp.count} copies &bull; Hash: {grp.contentHash.substring(0, 10)}…
                          </div>
                        </div>
                      </div>

                      <div style={{ display: 'flex', alignItems: 'center', gap: '14px' }}>
                        <span
                          style={{
                            fontSize: '12px',
                            fontWeight: 600,
                            padding: '3px 8px',
                            borderRadius: '4px',
                            background: '#FDEEEE',
                            color: '#C53030',
                          }}
                        >
                          +{formatBytes(grp.reclaimableBytes)} wasted
                        </span>
                        <Icon name={isExpanded ? 'chevron-up' : 'chevron-down'} size={15} style={{ color: '#8C897E' }} />
                      </div>
                    </div>

                    {isExpanded && (
                      <div style={{ borderTop: '1px solid #EDE9DE', padding: '10px 16px', background: '#FAFAFA' }}>
                        <div style={{ fontSize: '11.5px', color: '#737067', marginBottom: '8px', fontWeight: 600 }}>
                          COPIES OF THIS FILE:
                        </div>
                        <div style={{ display: 'flex', flexDirection: 'column', gap: '6px' }}>
                          {grp.files.map((file, idx) => {
                            const isOriginal = idx === 0;
                            return (
                              <div
                                key={file.id}
                                style={{
                                  display: 'flex',
                                  alignItems: 'center',
                                  justifyContent: 'space-between',
                                  padding: '8px 10px',
                                  borderRadius: '6px',
                                  background: '#FFFFFF',
                                  border: '1px solid #EBE7DC',
                                }}
                              >
                                <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                                  <span
                                    style={{
                                      fontSize: '10.5px',
                                      fontWeight: 600,
                                      padding: '2px 6px',
                                      borderRadius: '4px',
                                      background: isOriginal ? '#EBF2ED' : '#F5F3ED',
                                      color: isOriginal ? '#3F6B4F' : '#737067',
                                    }}
                                  >
                                    {isOriginal ? 'Original' : `Copy #${idx}`}
                                  </span>
                                  <span style={{ fontSize: '12.5px', color: '#2B2A26' }}>{file.name}</span>
                                  <span style={{ fontSize: '11.5px', color: '#8C897E' }}>
                                    in &ldquo;{file.folderName}&rdquo;
                                  </span>
                                </div>

                                {!isOriginal && (
                                  <button
                                    onClick={() => handleRemoveSingleFile(file.id)}
                                    disabled={cleaning}
                                    style={{
                                      background: 'transparent',
                                      border: 'none',
                                      color: '#C53030',
                                      fontSize: '11.5px',
                                      cursor: 'pointer',
                                      fontWeight: 500,
                                      padding: '3px 8px',
                                      borderRadius: '4px',
                                    }}
                                    onMouseEnter={(e) => (e.currentTarget.style.background = '#FDEEEE')}
                                    onMouseLeave={(e) => (e.currentTarget.style.background = 'transparent')}
                                  >
                                    Delete this copy
                                  </button>
                                )}
                              </div>
                            );
                          })}
                        </div>
                      </div>
                    )}
                  </div>
                );
              })}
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
            Protected by SHA-256 binary checksum validation
          </span>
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
            Close
          </button>
        </div>
      </div>
    </div>
  );
}

