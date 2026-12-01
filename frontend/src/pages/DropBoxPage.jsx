import React, { useState, useEffect, useRef } from 'react';
import { useParams, Link } from 'react-router-dom';

function formatBytes(bytes) {
  if (!bytes || bytes === 0) return '0 B';
  const k = 1024;
  const sizes = ['B', 'KB', 'MB', 'GB', 'TB'];
  const i = Math.floor(Math.log(bytes) / Math.log(k));
  return parseFloat((bytes / Math.pow(k, i)).toFixed(1)) + ' ' + sizes[i];
}

export default function DropBoxPage() {
  const { token } = useParams();
  const [loading, setLoading] = useState(true);
  const [dropInfo, setDropInfo] = useState(null);
  const [error, setError] = useState(null);
  const [isExpired, setIsExpired] = useState(false);
  const [isQuotaReached, setIsQuotaReached] = useState(false);
  const [requiresPassword, setRequiresPassword] = useState(false);
  const [password, setPassword] = useState('');
  const [passwordError, setPasswordError] = useState('');

  // Upload state
  const [file, setFile] = useState(null);
  const [uploaderName, setUploaderName] = useState('');
  const [uploaderNote, setUploaderNote] = useState('');
  const [isUploading, setIsUploading] = useState(false);
  const [uploadProgress, setUploadProgress] = useState(0);
  const [uploadSuccess, setUploadSuccess] = useState(null);
  const [isDragging, setIsDragging] = useState(false);
  const fileInputRef = useRef(null);

  const fetchDropInfo = async () => {
    try {
      setLoading(true);
      setError(null);
      const res = await fetch(`/api/public/drop/${encodeURIComponent(token)}/info`);
      const data = await res.json();

      if (!res.ok) {
        if (res.status === 410) {
          if (data.quotaReached) setIsQuotaReached(true);
          else setIsExpired(true);
        }
        setError(data.message || 'Drop Box is unavailable');
        setLoading(false);
        return;
      }

      setDropInfo(data);
      setRequiresPassword(data.requiresPassword);
    } catch (err) {
      console.error(err);
      setError('Unable to connect to Drop Box server. Please try again.');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    if (token) {
      fetchDropInfo();
    }
  }, [token]);

  const handleDragOver = (e) => {
    e.preventDefault();
    setIsDragging(true);
  };

  const handleDragLeave = (e) => {
    e.preventDefault();
    setIsDragging(false);
  };

  const handleDrop = (e) => {
    e.preventDefault();
    setIsDragging(false);
    if (e.dataTransfer.files && e.dataTransfer.files.length > 0) {
      handleFileSelected(e.dataTransfer.files[0]);
    }
  };

  const handleFileChange = (e) => {
    if (e.target.files && e.target.files.length > 0) {
      handleFileSelected(e.target.files[0]);
    }
  };

  const handleFileSelected = (selectedFile) => {
    if (!dropInfo) return;
    const maxBytes = (dropInfo.maxFileSizeMb || 2048) * 1024 * 1024;
    if (selectedFile.size > maxBytes) {
      alert(`File size (${formatBytes(selectedFile.size)}) exceeds the maximum limit of ${dropInfo.maxFileSizeMb}MB.`);
      return;
    }
    setFile(selectedFile);
  };

  const handleUpload = async (e) => {
    e.preventDefault();
    if (!file) return;

    try {
      setIsUploading(true);
      setUploadProgress(10);
      setPasswordError('');

      const formData = new FormData();
      formData.append('file', file);
      formData.append('uploaderName', uploaderName || 'Anonymous Guest');
      formData.append('uploaderNote', uploaderNote);
      if (password) {
        formData.append('password', password);
      }

      const xhr = new XMLHttpRequest();
      xhr.open('POST', `/api/public/drop/${encodeURIComponent(token)}/upload`);

      if (password) {
        xhr.setRequestHeader('x-drop-password', password);
      }

      xhr.upload.onprogress = (event) => {
        if (event.lengthComputable) {
          const percent = Math.round((event.loaded / event.total) * 90);
          setUploadProgress(percent);
        }
      };

      xhr.onload = () => {
        setIsUploading(false);
        try {
          const res = JSON.parse(xhr.responseText);
          if (xhr.status >= 200 && xhr.status < 300) {
            setUploadProgress(100);
            setUploadSuccess(res);
            setFile(null);
            setUploaderNote('');
          } else {
            if (xhr.status === 401) {
              setPasswordError(res.message || 'Incorrect password');
            } else {
              alert(res.message || 'Upload failed');
            }
          }
        } catch (e) {
          alert('Upload completed with unexpected response');
        }
      };

      xhr.onerror = () => {
        setIsUploading(false);
        alert('Network error while dropping file. Please try again.');
      };

      xhr.send(formData);
    } catch (err) {
      setIsUploading(false);
      console.error(err);
      alert('Failed to upload file');
    }
  };

  return (
    <div style={{
      minHeight: '100vh',
      backgroundColor: '#f7f6f2',
      fontFamily: 'Inter, system-ui, -apple-system, sans-serif',
      color: '#2b2a26',
      display: 'flex',
      flexDirection: 'column',
      alignItems: 'center',
      justifyContent: 'center',
      padding: '24px 16px',
    }}>
      {/* Top Brand Bar */}
      <div style={{
        display: 'flex',
        alignItems: 'center',
        gap: '10px',
        marginBottom: '24px',
      }}>
        <div style={{
          width: '38px',
          height: '38px',
          borderRadius: '10px',
          backgroundColor: '#3f6b4f',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          color: '#fff',
          fontSize: '20px',
          fontWeight: 700,
          boxShadow: '0 2px 6px rgba(63,107,79,0.3)',
        }}>
          📯
        </div>
        <div>
          <div style={{ fontSize: '18px', fontWeight: 800, color: '#2b2a26', letterSpacing: '-0.02em' }}>
            DriveSync Blind Drop
          </div>
          <div style={{ fontSize: '12px', color: '#7a776e', fontWeight: 500 }}>
            Zero-Knowledge Virtual Mailbox
          </div>
        </div>
      </div>

      {/* Main Container Card */}
      <div style={{
        backgroundColor: '#ffffff',
        border: '1px solid #dedacd',
        borderRadius: '24px',
        padding: '36px',
        maxWidth: '620px',
        width: '100%',
        boxShadow: '0 8px 30px rgba(43,42,38,0.06)',
      }}>
        {loading ? (
          <div style={{ textAlign: 'center', padding: '60px 20px' }}>
            <div style={{
              width: '40px',
              height: '40px',
              border: '3px solid #e0ddd3',
              borderTopColor: '#3f6b4f',
              borderRadius: '50%',
              margin: '0 auto 16px',
              animation: 'spin 0.8s linear infinite',
            }} />
            <style>{`@keyframes spin { 100% { transform: rotate(360deg); } }`}</style>
            <div style={{ fontSize: '15px', fontWeight: 600, color: '#5c5a52' }}>
              Opening Secure Drop Box...
            </div>
          </div>
        ) : error ? (
          <div style={{ textAlign: 'center', padding: '40px 10px' }}>
            <div style={{ fontSize: '48px', marginBottom: '16px' }}>
              {isQuotaReached ? '📦' : isExpired ? '⏳' : '🔒'}
            </div>
            <h3 style={{ fontSize: '20px', fontWeight: 700, color: '#991b1b', marginBottom: '8px' }}>
              {isQuotaReached ? 'Upload Limit Reached' : isExpired ? 'Drop Box Expired' : 'Drop Box Unavailable'}
            </h3>
            <p style={{ fontSize: '14px', color: '#7a776e', maxWidth: '400px', margin: '0 auto 20px', lineHeight: 1.5 }}>
              {error}
            </p>
            <Link
              to="/"
              style={{
                display: 'inline-block',
                padding: '10px 20px',
                borderRadius: '10px',
                backgroundColor: '#f4f1ea',
                border: '1px solid #dedacd',
                color: '#2b2a26',
                fontWeight: 600,
                fontSize: '13px',
                textDecoration: 'none',
              }}
            >
              Return to Home
            </Link>
          </div>
        ) : uploadSuccess ? (
          /* Success Receipt Card */
          <div style={{ textAlign: 'center', padding: '20px 10px' }}>
            <div style={{
              width: '64px',
              height: '64px',
              borderRadius: '50%',
              backgroundColor: '#dcfce7',
              border: '2px solid #86efac',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              fontSize: '32px',
              margin: '0 auto 16px',
            }}>
              ✅
            </div>
            <h3 style={{ fontSize: '22px', fontWeight: 800, color: '#166534', marginBottom: '8px' }}>
              Drop Received Successfully!
            </h3>
            <p style={{ fontSize: '14px', color: '#5c5a52', lineHeight: 1.6, marginBottom: '24px' }}>
              Your file has been safely dropped into <b>{dropInfo.ownerName}</b>'s private drive.
              The owner has been notified.
            </p>

            <div style={{
              backgroundColor: '#f9f8f5',
              border: '1px solid #dedacd',
              borderRadius: '14px',
              padding: '16px',
              textAlign: 'left',
              marginBottom: '24px',
            }}>
              <div style={{ fontSize: '11px', fontWeight: 700, color: '#7a776e', textTransform: 'uppercase', marginBottom: '8px', letterSpacing: '0.04em' }}>
                Drop Confirmation Receipt
              </div>
              <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: '13.5px', marginBottom: '6px' }}>
                <span style={{ color: '#7a776e' }}>File:</span>
                <span style={{ fontWeight: 600, color: '#2b2a26' }}>{uploadSuccess.receipt?.fileName}</span>
              </div>
              <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: '13.5px', marginBottom: '6px' }}>
                <span style={{ color: '#7a776e' }}>Size:</span>
                <span style={{ fontWeight: 600, color: '#2b2a26' }}>{formatBytes(uploadSuccess.receipt?.size)}</span>
              </div>
              <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: '13.5px', marginBottom: '6px' }}>
                <span style={{ color: '#7a776e' }}>Uploader:</span>
                <span style={{ fontWeight: 600, color: '#2b2a26' }}>{uploadSuccess.receipt?.uploader}</span>
              </div>
              <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: '13.5px' }}>
                <span style={{ color: '#7a776e' }}>Delivered:</span>
                <span style={{ fontWeight: 600, color: '#2b2a26' }}>{new Date().toLocaleTimeString()}</span>
              </div>
            </div>

            <button
              type="button"
              onClick={() => {
                setUploadSuccess(null);
                setFile(null);
                fetchDropInfo();
              }}
              style={{
                padding: '10px 24px',
                borderRadius: '12px',
                backgroundColor: '#3f6b4f',
                color: '#ffffff',
                border: 'none',
                fontWeight: 700,
                fontSize: '14px',
                cursor: 'pointer',
                boxShadow: '0 2px 8px rgba(63,107,79,0.25)',
              }}
            >
              Drop Another File
            </button>
          </div>
        ) : (
          /* Active Drop Portal */
          <div>
            {/* Header / Info */}
            <div style={{ marginBottom: '20px' }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: '8px', marginBottom: '8px', flexWrap: 'wrap' }}>
                <span style={{
                  padding: '4px 10px',
                  borderRadius: '999px',
                  backgroundColor: '#dce8df',
                  color: '#2f4e3b',
                  fontSize: '11px',
                  fontWeight: 700,
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: '4px',
                }}>
                  📯 Private Drop Box
                </span>
                <span style={{
                  padding: '4px 10px',
                  borderRadius: '999px',
                  backgroundColor: '#eff6ff',
                  color: '#1e40af',
                  border: '1px solid #bfdbfe',
                  fontSize: '11px',
                  fontWeight: 700,
                }}>
                  Max {dropInfo.maxFileSizeMb}MB
                </span>
                {dropInfo.maxUploads && (
                  <span style={{
                    padding: '4px 10px',
                    borderRadius: '999px',
                    backgroundColor: '#fef3c7',
                    color: '#92400e',
                    border: '1px solid #fde68a',
                    fontSize: '11px',
                    fontWeight: 700,
                  }}>
                    {Math.max(0, dropInfo.maxUploads - dropInfo.uploadCount)} uploads remaining
                  </span>
                )}
              </div>

              <h2 style={{
                fontSize: '24px',
                fontWeight: 800,
                color: '#2b2a26',
                marginBottom: '6px',
                letterSpacing: '-0.02em',
              }}>
                {dropInfo.title}
              </h2>

              <div style={{ fontSize: '13px', color: '#5c5a52', marginBottom: '14px' }}>
                Owner: <b style={{ color: '#2b2a26' }}>{dropInfo.ownerName}</b>
              </div>

              {dropInfo.description && (
                <div style={{
                  backgroundColor: '#f9f8f5',
                  border: '1px solid #dedacd',
                  borderRadius: '12px',
                  padding: '12px 16px',
                  fontSize: '13px',
                  color: '#44423d',
                  lineHeight: 1.5,
                  marginBottom: '16px',
                }}>
                  💡 <b>Instructions:</b> {dropInfo.description}
                </div>
              )}

              {/* Blind Security Banner */}
              <div style={{
                backgroundColor: '#f0fdf4',
                border: '1px solid #bbf7d0',
                borderRadius: '12px',
                padding: '10px 14px',
                display: 'flex',
                alignItems: 'center',
                gap: '8px',
                fontSize: '12px',
                color: '#166534',
                fontWeight: 500,
              }}>
                <span style={{ fontSize: '16px' }}>🔒</span>
                <div>
                  <b>Blind Isolation Guarantee:</b> You can drop files freely without creating an account.
                  Existing files in this folder remain strictly confidential and invisible to guests.
                </div>
              </div>
            </div>

            {/* Password Protection input if enabled */}
            {requiresPassword && (
              <div style={{
                backgroundColor: '#fffbeb',
                border: '1px solid #fde68a',
                borderRadius: '12px',
                padding: '14px 16px',
                marginBottom: '20px',
              }}>
                <label style={{ display: 'block', fontSize: '12px', fontWeight: 700, color: '#92400e', marginBottom: '6px' }}>
                  🔑 Drop Box Password Required
                </label>
                <input
                  type="password"
                  placeholder="Enter access password provided by host..."
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  style={{
                    width: '100%',
                    padding: '8px 12px',
                    borderRadius: '8px',
                    border: '1px solid #d97706',
                    fontSize: '13px',
                    outline: 'none',
                    backgroundColor: '#fff',
                  }}
                />
                {passwordError && (
                  <div style={{ fontSize: '11px', color: '#b91c1c', marginTop: '4px', fontWeight: 600 }}>
                    {passwordError}
                  </div>
                )}
              </div>
            )}

            {/* Drag & Drop Zone */}
            <div
              onDragOver={handleDragOver}
              onDragLeave={handleDragLeave}
              onDrop={handleDrop}
              onClick={() => fileInputRef.current?.click()}
              style={{
                border: `2px dashed ${isDragging ? '#3f6b4f' : '#dedacd'}`,
                backgroundColor: isDragging ? '#eaf2ec' : '#f9f8f5',
                borderRadius: '18px',
                padding: '36px 20px',
                textAlign: 'center',
                cursor: 'pointer',
                transition: 'all 0.15s ease',
                marginBottom: '20px',
              }}
            >
              <input
                ref={fileInputRef}
                type="file"
                style={{ display: 'none' }}
                onChange={handleFileChange}
              />
              <div style={{ fontSize: '40px', marginBottom: '10px' }}>
                {file ? '📄' : '📤'}
              </div>

              {file ? (
                <div>
                  <div style={{ fontSize: '15px', fontWeight: 700, color: '#2b2a26', marginBottom: '4px' }}>
                    {file.name}
                  </div>
                  <div style={{ fontSize: '12.5px', color: '#5c5a52' }}>
                    {formatBytes(file.size)} • Click or drag another file to replace
                  </div>
                </div>
              ) : (
                <div>
                  <div style={{ fontSize: '15px', fontWeight: 700, color: '#2b2a26', marginBottom: '4px' }}>
                    Drag & drop your file here, or <span style={{ color: '#3f6b4f', textDecoration: 'underline' }}>browse</span>
                  </div>
                  <div style={{ fontSize: '12.5px', color: '#7a776e' }}>
                    Supports documents, images, archives, videos (up to {dropInfo.maxFileSizeMb}MB)
                  </div>
                </div>
              )}
            </div>

            {/* Optional Uploader Details */}
            <div style={{ display: 'grid', gridTemplateColumns: '1fr', gap: '12px', marginBottom: '24px' }}>
              <div>
                <label style={{ display: 'block', fontSize: '12px', fontWeight: 700, color: '#5c5a52', marginBottom: '4px' }}>
                  Your Name or Organization (Optional)
                </label>
                <input
                  type="text"
                  placeholder="e.g. Alice / Acme Design Studio"
                  value={uploaderName}
                  onChange={(e) => setUploaderName(e.target.value)}
                  style={{
                    width: '100%',
                    padding: '8px 12px',
                    borderRadius: '8px',
                    border: '1px solid #dedacd',
                    fontSize: '13px',
                    outline: 'none',
                    backgroundColor: '#fcfbf9',
                  }}
                />
              </div>

              <div>
                <label style={{ display: 'block', fontSize: '12px', fontWeight: 700, color: '#5c5a52', marginBottom: '4px' }}>
                  Note for {dropInfo.ownerName} (Optional)
                </label>
                <textarea
                  rows={2}
                  placeholder="e.g. Here are the signed contracts and raw photo files for review."
                  value={uploaderNote}
                  onChange={(e) => setUploaderNote(e.target.value)}
                  style={{
                    width: '100%',
                    padding: '8px 12px',
                    borderRadius: '8px',
                    border: '1px solid #dedacd',
                    fontSize: '13px',
                    outline: 'none',
                    backgroundColor: '#fcfbf9',
                    fontFamily: 'inherit',
                    resize: 'vertical',
                  }}
                />
              </div>
            </div>

            {/* Upload Progress Bar */}
            {isUploading && (
              <div style={{ marginBottom: '20px' }}>
                <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: '12px', fontWeight: 600, marginBottom: '6px' }}>
                  <span>Delivering to Drop Box...</span>
                  <span>{uploadProgress}%</span>
                </div>
                <div style={{ width: '100%', height: '8px', backgroundColor: '#e0ddd3', borderRadius: '4px', overflow: 'hidden' }}>
                  <div style={{
                    width: `${uploadProgress}%`,
                    height: '100%',
                    backgroundColor: '#3f6b4f',
                    transition: 'width 0.2s ease',
                  }} />
                </div>
              </div>
            )}

            {/* Drop Button */}
            <button
              type="button"
              onClick={handleUpload}
              disabled={!file || isUploading}
              style={{
                width: '100%',
                padding: '12px 20px',
                borderRadius: '12px',
                backgroundColor: !file || isUploading ? '#a3b8aa' : '#3f6b4f',
                color: '#ffffff',
                border: 'none',
                fontWeight: 700,
                fontSize: '15px',
                cursor: !file || isUploading ? 'not-allowed' : 'pointer',
                boxShadow: !file || isUploading ? 'none' : '0 2px 10px rgba(63,107,79,0.3)',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
                gap: '8px',
                transition: 'background-color 0.15s ease',
              }}
            >
              <span>📯</span>
              <span>{isUploading ? 'Dropping File...' : 'Securely Drop File'}</span>
            </button>
          </div>
        )}
      </div>

      <div style={{ marginTop: '20px', fontSize: '12px', color: '#9e9b91', textAlign: 'center' }}>
        Encrypted file transfer • Blind isolation verified • Powered by DriveSync
      </div>
    </div>
  );
}

