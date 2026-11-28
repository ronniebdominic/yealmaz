import SidebarToggle from '../components/SidebarToggle';
import { useEffect, useState, useCallback, useMemo, useRef } from 'react';
import { useNavigate } from 'react-router-dom';
import { useAuth } from '../AuthContext';
import { StatusBadge, PaymentBadge } from '../components/StatusBadge';
import SearchableSelect from '../components/SearchableSelect';
import FilterBar from '../components/FilterBar';
import ExportMenu from '../components/ExportMenu';
import Pagination from '../components/Pagination';
import CaseDetailModal from '../components/CaseDetailModal';
import { printCaseLabel } from '../utils/printLabel';
import api, { downloadExport } from '../api';
import toast from 'react-hot-toast';
import { format } from 'date-fns';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import {
  MdTwoWheeler, MdLocalShipping, MdDirectionsBike, MdInventory2, MdCheckCircle,
  MdCelebration, MdSettings, MdCreditCard, MdBolt, MdLightbulb, MdCall,
  MdLocationOn, MdWarning, MdAutorenew, MdPerson, MdHandshake, MdAssignment,
  MdClose, MdLocalHospital, MdMap, MdSearch, MdDelete, MdBlock,
} from 'react-icons/md';
import { todayLocal } from '../utils/date';
import LeaveRequestButton from '../components/LeaveRequestButton';
import LiveTrackingMap from '../components/LiveTrackingMap';
import ThemeToggle from '../components/ThemeToggle';

const ETB = (v) => v != null ? `Br ${Number(v).toLocaleString('en-US')}` : '—';

// ── Executive assign modal ────────────────────────────────
function AssignModal({ caseData, executives, mode, onConfirm, onClose, loading }) {
  const [selectedExecId, setSelectedExecId] = useState('');
  const TitleIcon = mode === 'pickup' ? MdTwoWheeler : mode === 'reassign' ? MdAutorenew : MdLocalShipping;
  const title = mode === 'pickup' ? 'Assign Pickup Driver' : mode === 'reassign' ? 'Reassign Delivery Driver' : 'Assign Delivery Driver';
  const current = caseData.assignedDelivery;

  return (
    <div className="modal-overlay" onClick={e => e.target === e.currentTarget && onClose()}>
      <div className="modal">
        <div className="modal-header">
          <div className="modal-title" style={{ display: 'flex', alignItems: 'center', gap: 8 }}><TitleIcon className="mi" size={18} /> {title}</div>
          <button className="modal-close" onClick={onClose}><MdClose className="mi" size={18} /></button>
        </div>
        <div className="modal-body">
          <div style={{ background: 'var(--surface-2)', borderRadius: 10, padding: '12px 14px', marginBottom: 14, border: '1px solid var(--border)' }}>
            <div className="case-number" style={{ marginBottom: 2 }}>{caseData.caseNumber}</div>
            <div style={{ fontSize: 15, fontWeight: 700, color: 'var(--text-1)', marginBottom: 2 }}>{caseData.patientName}</div>
            <div style={{ fontSize: 13, color: 'var(--text-2)', display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: 4 }}>
              {caseData.workType} · <MdLocalHospital className="mi" size={13} /> {caseData.clinic?.name}
              {caseData.clinic?.station && <span style={{ color: 'var(--accent)', fontWeight: 600, display: 'inline-flex', alignItems: 'center', gap: 3 }}> · <MdLocationOn size={13} /> {caseData.clinic.station}</span>}
              {caseData.clinic?.zone?.name && <span style={{ color: 'var(--blue)', fontWeight: 600, display: 'inline-flex', alignItems: 'center', gap: 3 }}> · <MdMap size={13} /> {caseData.clinic.zone.name}</span>}
            </div>
            {caseData.clinic?.address && (
              <div style={{ fontSize: 12, color: 'var(--text-3)', marginTop: 4, display: 'flex', alignItems: 'center', gap: 4 }}><MdLocationOn className="mi" size={13} /> {caseData.clinic.address}</div>
            )}
          </div>
          {current && (
            <div style={{ background: 'var(--amber-dim)', borderRadius: 8, padding: '8px 12px', marginBottom: 12, fontSize: 13, color: 'var(--amber)', display: 'flex', alignItems: 'center', gap: 6 }}>
              <MdWarning className="mi" size={15} /> Currently: <strong>{current.name}</strong>
            </div>
          )}
          <label style={{ fontSize: 11, fontWeight: 700, color: 'var(--text-3)', display: 'block', marginBottom: 8, letterSpacing: 0.5 }}>
            SELECT DRIVER
          </label>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 8, marginBottom: 20 }}>
            {[...executives]
              .sort((a, b) => {
                const clinicStation = caseData.clinic?.station?.trim().toLowerCase();
                const clinicZoneId  = caseData.clinic?.zone?.id;
                const rank = (e) => {
                  if (clinicStation && e.station?.trim().toLowerCase() === clinicStation) return 0;
                  if (clinicZoneId && e.zone?.id === clinicZoneId) return 1;
                  return 2;
                };
                return rank(a) - rank(b);
              })
              .map(exec => {
              const active = exec.assignedDeliveries?.length || 0;
              const sel = selectedExecId === exec.id;
              const clinicStation = caseData.clinic?.station?.trim().toLowerCase();
              const clinicZoneId  = caseData.clinic?.zone?.id;
              const sameStation = clinicStation && exec.station?.trim().toLowerCase() === clinicStation;
              const sameZone    = !sameStation && clinicZoneId && exec.zone?.id === clinicZoneId;
              return (
                <button key={exec.id} onClick={() => setSelectedExecId(exec.id)} style={{
                  display: 'flex', alignItems: 'center', justifyContent: 'space-between',
                  padding: '12px 14px', borderRadius: 10, cursor: 'pointer', textAlign: 'left',
                  border: `2px solid ${sel ? 'var(--accent)' : sameStation ? 'var(--green)' : sameZone ? 'var(--blue)' : 'var(--border)'}`,
                  background: sel ? 'var(--accent-dim)' : 'var(--surface-2)',
                  transition: 'all .15s',
                }}>
                  <div>
                    <div style={{ fontSize: 14, fontWeight: 700, color: 'var(--text-1)' }}>{sel ? '✓ ' : ''}{exec.name}</div>
                    <div style={{ fontSize: 12, color: 'var(--text-3)' }}>
                      {exec.email}
                      {exec.station && <span style={{ display: 'inline-flex', alignItems: 'center', gap: 2 }}> · <MdLocationOn size={12} /> {exec.station}</span>}
                      {exec.zone?.name && <span style={{ display: 'inline-flex', alignItems: 'center', gap: 2 }}> · <MdMap size={12} /> {exec.zone.name}</span>}
                      {sameStation && <span style={{ color: 'var(--green)', fontWeight: 700 }}> · ✓ same station</span>}
                      {sameZone && <span style={{ color: 'var(--blue)', fontWeight: 700 }}> · ✓ same zone</span>}
                    </div>
                  </div>
                  <div style={{
                    fontSize: 12, fontWeight: 700, padding: '4px 10px', borderRadius: 20,
                    background: active === 0 ? 'var(--green-dim)' : active < 3 ? 'var(--amber-dim)' : 'var(--red-dim)',
                    color:      active === 0 ? 'var(--green)' : active < 3 ? 'var(--amber)' : 'var(--red)',
                  }}>
                    {active} active
                  </div>
                </button>
              );
            })}
          </div>
          <div style={{ display: 'flex', gap: 10 }}>
            <button className="btn btn-ghost" onClick={onClose} disabled={loading}>Cancel</button>
            <button className="btn btn-primary" style={{ flex: 1, justifyContent: 'center' }}
              onClick={() => onConfirm(selectedExecId)} disabled={loading || !selectedExecId}>
              {loading ? 'Assigning…' : title}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}

// ── Cancel Pickup modal ───────────────────────────────────
// Records that a driver went to the clinic but the clinic decided to cancel
// the order on the spot — it was never picked up. Requires a reason so
// there's an audit trail (visible on the case's stage history) even though
// the case disappears from the active pipeline right away.
function CancelPickupModal({ caseData, onConfirm, onClose, loading }) {
  const [reason, setReason] = useState('');
  return (
    <div className="modal-overlay" onClick={e => e.target === e.currentTarget && onClose()}>
      <div className="modal" style={{ maxWidth: 440 }}>
        <div className="modal-header">
          <div className="modal-title" style={{ display: 'flex', alignItems: 'center', gap: 6 }}><MdBlock className="mi" size={16} /> Cancel — Not Picked Up</div>
          <button className="modal-close" onClick={onClose}><MdClose className="mi" size={18} /></button>
        </div>
        <div className="modal-body">
          <div style={{ background: 'var(--surface-2)', borderRadius: 10, padding: '12px 14px', marginBottom: 14, border: '1px solid var(--border)' }}>
            <div style={{ fontSize: 15, fontWeight: 700, color: 'var(--text-1)', marginBottom: 2 }}>{caseData.patientName}</div>
            <div style={{ fontSize: 13, color: 'var(--text-2)', display: 'flex', alignItems: 'center', gap: 4 }}>
              {caseData.workType} · <MdLocalHospital className="mi" size={13} /> {caseData.clinic?.name}
            </div>
          </div>
          <label style={{ fontSize: 11, fontWeight: 700, color: 'var(--text-3)', display: 'block', marginBottom: 6, letterSpacing: 0.5 }}>
            REASON *
          </label>
          <textarea
            rows={3}
            placeholder="e.g. Clinic decided not to send the case…"
            value={reason}
            onChange={e => setReason(e.target.value)}
            style={{ width: '100%', padding: '8px 10px', fontSize: 13, borderRadius: 8, border: '1px solid var(--border)', background: 'var(--surface)', resize: 'vertical', fontFamily: 'inherit', marginBottom: 16 }}
          />
          <div style={{ display: 'flex', gap: 10 }}>
            <button className="btn btn-ghost" onClick={onClose} disabled={loading}>Back</button>
            <button className="btn btn-danger" style={{ flex: 1, justifyContent: 'center' }}
              onClick={() => onConfirm(reason)} disabled={loading || !reason.trim()}>
              {loading ? 'Cancelling…' : 'Confirm Cancellation'}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}

// ── Delete Order confirm modal ────────────────────────────
// Mirrors AdminCases.jsx's DeleteConfirmModal — same warning copy/styling —
// scoped here to orders Dispatch is allowed to delete (never accepted yet).
function DeleteOrderConfirmModal({ caseData, onConfirm, onClose, deleting }) {
  return (
    <div className="modal-overlay" onClick={e => e.target === e.currentTarget && onClose()}>
      <div className="modal" style={{ maxWidth: 440 }}>
        <div className="modal-header">
          <div className="modal-title" style={{ color: 'var(--red)', display: 'flex', alignItems: 'center', gap: 6 }}><MdWarning className="mi" size={16} /> Delete Order</div>
          <button className="modal-close" onClick={onClose}>×</button>
        </div>
        <div className="modal-body">
          <div style={{ background: 'rgba(229,62,62,0.05)', border: '1px solid rgba(229,62,62,0.2)', borderRadius: 10, padding: '12px 14px', marginBottom: 16 }}>
            <div style={{ fontWeight: 700, fontSize: 15 }}>{caseData.patientName}</div>
            <div style={{ fontSize: 13, color: 'var(--text-2)', marginTop: 4, display: 'flex', alignItems: 'center', gap: 4 }}>
              {caseData.workType} · <MdLocalHospital size={13} /> {caseData.clinic?.name}
            </div>
          </div>
          <p style={{ fontSize: 13, color: 'var(--text-2)', lineHeight: 1.6, marginBottom: 20 }}>
            This will permanently delete the order and <strong style={{ color: 'var(--text-1)' }}>all associated records</strong>.
            This <strong style={{ color: 'var(--red)' }}>cannot be undone</strong>.
          </p>
          <div style={{ display: 'flex', gap: 8 }}>
            <button className="btn btn-ghost" onClick={onClose} style={{ flex: 1 }}>Cancel</button>
            <button
              onClick={onConfirm}
              disabled={deleting}
              style={{
                flex: 2, display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 6,
                background: deleting ? 'var(--border)' : 'var(--red)',
                color: '#fff', border: 'none', borderRadius: 8,
                padding: '9px 18px', fontSize: 13, fontWeight: 700,
                cursor: deleting ? 'not-allowed' : 'pointer',
              }}
            >
              {deleting ? 'Deleting…' : <><MdDelete size={15} /> Delete Permanently</>}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}

// ── Request Payment modal ─────────────────────────────────
const DISPATCH_FLAT_PRICE_TYPES = new Set([
  'Night Guard', 'Night Guard Soft', 'Night Guard Hard',
  'Retainer', 'Orthodontic Retainer', 'Clear Aligner', 'Clear Aligner Setup',
  'Bleaching Tray', 'Flexible Denture', 'Fexible Denture', '3D Printed Model',
  'Sports Guard', 'Bite Splint', 'Gingival Mask', 'Complete Denture',
]);

function PaymentModal({ caseData, onClose, onSuccess }) {
  // Priority: payment.amount → case.totalAmount → computed from price list
  const preset = caseData.payment?.amount ?? caseData.totalAmount ?? null;
  const [amount, setAmount] = useState(preset !== null ? String(preset) : '');
  const [notes,  setNotes]  = useState('');
  const [saving, setSaving] = useState(false);
  const [calcHint, setCalcHint] = useState(null);

  useEffect(() => {
    if (!caseData.workType) return;
    api.get('/prices').then(r => {
      const entry = (r.data || []).find(p => p.workType === caseData.workType);
      if (!entry) return;
      const isExpress = caseData.deliveryType === 'EXPRESS' && entry.expressPrice != null;
      const unitPrice = isExpress ? entry.expressPrice : entry.price;
      const isFlat = !!entry.isFlatRate || DISPATCH_FLAT_PRICE_TYPES.has(caseData.workType);
      const count = isFlat ? 1 : Math.max(1, caseData.units || 1);
      const total = Math.round(unitPrice * count * (caseData.isRedo ? 0.5 : 1));
      setCalcHint({ unitPrice, count, isFlat, isExpress, isRedo: caseData.isRedo, total });
      if (preset === null) setAmount(String(total));
    }).catch(() => {});
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const submit = async () => {
    if (!amount || parseFloat(amount) <= 0) return toast.error('Enter a valid amount');
    setSaving(true);
    try {
      await api.post(`/payments/${caseData.id}/request`, { amount, notes });
      toast.success('Payment request sent!');
      onSuccess();
    } catch (err) {
      toast.error(err.response?.data?.error || 'Failed');
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="modal-overlay" onClick={e => e.target === e.currentTarget && onClose()}>
      <div className="modal">
        <div className="modal-header">
          <div className="modal-title" style={{ display: 'flex', alignItems: 'center', gap: 8 }}><MdCreditCard className="mi" size={18} /> Request Payment</div>
          <button className="modal-close" onClick={onClose}><MdClose className="mi" size={18} /></button>
        </div>
        <div className="modal-body">
          {/* Case summary */}
          <div style={{ background: 'var(--surface-2)', borderRadius: 10, padding: '12px 14px', marginBottom: 14, border: '1px solid var(--border)', fontSize: 13 }}>
            <div className="case-number">{caseData.caseNumber}</div>
            <div style={{ fontWeight: 700, color: 'var(--text-1)', marginTop: 4 }}>{caseData.patientName} · {caseData.clinic?.name}</div>
            <div style={{ fontSize: 12, color: 'var(--text-3)', marginTop: 2, display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: 3 }}>
              {caseData.workType}{caseData.units ? ` · ${caseData.units} unit${caseData.units !== 1 ? 's' : ''}` : ''}
              {caseData.deliveryType === 'EXPRESS' && <span style={{ display: 'inline-flex', alignItems: 'center', gap: 2 }}> · <MdBolt size={13} /> Express</span>}
            </div>
          </div>

          <div className="form-group">
            <label>Amount (Br) *</label>
            <input
              type="number"
              value={amount}
              onChange={e => setAmount(e.target.value)}
              placeholder="0.00"
              style={{ fontSize: 16, fontWeight: 700 }}
            />
            {calcHint && (
              <div style={{ fontSize: 11, color: 'var(--text-3)', marginTop: 4, display: 'flex', alignItems: 'center', gap: 4, flexWrap: 'wrap' }}>
                <MdLightbulb size={14} />
                <span>
                  Br {calcHint.unitPrice.toLocaleString('en-US')}
                  {!calcHint.isFlat && calcHint.count > 1 && ` × ${calcHint.count} units`}
                  {calcHint.isExpress && ' · ⚡ express'}
                  {calcHint.isRedo && ' · 50% redo'}
                  {' = '}
                  <strong style={{ color: 'var(--text-1)' }}>Br {calcHint.total.toLocaleString('en-US')}</strong>
                  {preset !== null && Number(preset) !== calcHint.total && (
                    <span style={{ color: 'var(--amber)', marginLeft: 6 }}>
                      (case stored Br {Number(preset).toLocaleString('en-US')})
                    </span>
                  )}
                </span>
              </div>
            )}
          </div>

          <div className="form-group">
            <label>Notes</label>
            <textarea rows={2} value={notes} onChange={e => setNotes(e.target.value)} placeholder="Optional note to clinic…" />
          </div>

          <div style={{ display: 'flex', gap: 10 }}>
            <button className="btn btn-ghost" onClick={onClose} disabled={saving}>Cancel</button>
            <button className="btn btn-primary" style={{ flex: 1, justifyContent: 'center' }} onClick={submit} disabled={saving}>
              {saving ? 'Sending…' : <><MdCreditCard className="mi" size={15} /> Send Request</>}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}

// ── Cell helpers ──────────────────────────────────────────
const Th = ({ children, style }) => (
  <th style={{ padding: '10px 14px', fontSize: 11, fontWeight: 700, color: 'var(--text-3)', textTransform: 'uppercase', letterSpacing: 0.5, whiteSpace: 'nowrap', ...style }}>
    {children}
  </th>
);
const Td = ({ children, style }) => (
  <td style={{ padding: '11px 14px', fontSize: 13, verticalAlign: 'middle', ...style }}>
    {children}
  </td>
);

// ── Phone Order Modal (telephonic intake) ────────────────
function PhoneOrderModal({ executives, onClose, onSuccess }) {
  const [form, setForm] = useState({
    existingClinicId: '', clinicName: '', clinicPhone: '', clinicAddress: '',
    doctorName: '', doctorPhone: '', notes: '',
    assignToExecutiveId: '', deliveryType: 'NORMAL', selfDropOff: false,
  });
  const [clinics, setClinics] = useState([]);
  const [saving, setSaving] = useState(false);
  const [useExisting, setUseExisting] = useState(true);

  useEffect(() => {
    api.get('/clinics').then(r => setClinics(r.data)).catch(() => {});
  }, []);

  const set = (f) => (e) => setForm(prev => ({ ...prev, [f]: e.target.value }));
  const inp = { width: '100%', padding: '7px 10px', fontSize: 13, borderRadius: 8, border: '1px solid var(--border)', background: 'var(--surface-2)', fontFamily: 'inherit' };
  const lbl = { fontSize: 11, fontWeight: 700, color: 'var(--text-3)', display: 'block', marginBottom: 4 };

  const submit = async () => {
    if (useExisting && !form.existingClinicId) return toast.error('Select a clinic or switch to manual entry');
    if (!useExisting && !form.clinicName.trim()) return toast.error('Clinic name is required');

    setSaving(true);
    try {
      await api.post('/dispatch/phone-order', {
        clinicId: useExisting ? form.existingClinicId : undefined,
        clinicName:    !useExisting ? form.clinicName    : undefined,
        clinicPhone:   !useExisting ? form.clinicPhone   : undefined,
        clinicAddress: !useExisting ? form.clinicAddress : undefined,
        patientName:   'TBD',   // receptionist fills details on acceptance
        doctorName:    form.doctorName || undefined,
        doctorPhone:   form.doctorPhone || undefined,
        notes:         form.notes || undefined,
        assignToExecutiveId: !form.selfDropOff ? (form.assignToExecutiveId || undefined) : undefined,
        deliveryType:  form.deliveryType,
        selfDropOff:   form.selfDropOff || undefined,
      });
      toast.success('Phone order placed!');
      onSuccess();
    } catch (err) {
      toast.error(err.response?.data?.error || 'Failed to place order');
    } finally {
      setSaving(false);
    }
  };

  // Clicking the dark backdrop used to close the form and throw away whatever
  // was typed — including when a text selection was dragged and released just
  // outside the form. Now the backdrop only closes it when the click both
  // started and ended there AND nothing has been filled in yet; otherwise use × / Cancel.
  const isDirty = Object.entries(form).some(([k, v]) =>
    k === 'deliveryType' ? v !== 'NORMAL' : (typeof v === 'string' ? v.trim() !== '' : !!v));
  const [downOnBackdrop, setDownOnBackdrop] = useState(false);

  return (
    <div className="modal-overlay"
      onMouseDown={e => setDownOnBackdrop(e.target === e.currentTarget)}
      onClick={e => { if (downOnBackdrop && e.target === e.currentTarget && !isDirty) onClose(); }}>
      <div className="modal" style={{ maxWidth: 520 }}>
        <div className="modal-header">
          <div className="modal-title" style={{ display: 'flex', alignItems: 'center', gap: 8 }}><MdCall className="mi" size={18} /> New Phone Order</div>
          <button className="modal-close" onClick={onClose}>×</button>
        </div>
        <div className="modal-body" style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>

          {/* Clinic */}
          <div>
            <div style={{ display: 'flex', gap: 8, marginBottom: 8 }}>
              <button onClick={() => setUseExisting(true)}
                className={`filter-chip${useExisting ? ' active' : ''}`} style={{ fontSize: 12 }}>
                Select Existing Clinic
              </button>
              <button onClick={() => setUseExisting(false)}
                className={`filter-chip${!useExisting ? ' active' : ''}`} style={{ fontSize: 12 }}>
                New / Manual Entry
              </button>
            </div>
            {useExisting ? (
              <select value={form.existingClinicId} onChange={set('existingClinicId')} style={inp}>
                <option value="">— Select clinic —</option>
                {clinics.map(c => <option key={c.id} value={c.id}>{c.name}{c.phone ? ` · ${c.phone}` : ''}</option>)}
              </select>
            ) : (
              <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 8 }}>
                <div>
                  <label style={lbl}>CLINIC / DENTIST NAME *</label>
                  <input style={inp} placeholder="Dr. Ahmed Dental Clinic" value={form.clinicName} onChange={set('clinicName')} />
                </div>
                <div>
                  <label style={lbl}>CONTACT PHONE</label>
                  <input style={inp} placeholder="+251 911 000 000" value={form.clinicPhone} onChange={set('clinicPhone')} />
                </div>
                <div style={{ gridColumn: '1/-1' }}>
                  <label style={lbl}>LOCATION / ADDRESS</label>
                  <input style={inp} placeholder="Bole, Addis Ababa" value={form.clinicAddress} onChange={set('clinicAddress')} />
                </div>
              </div>
            )}
          </div>

          {/* Doctor info */}
          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 8 }}>
            <div>
              <label style={lbl}>DOCTOR NAME</label>
              <input style={inp} placeholder="Dr. Sarah" value={form.doctorName} onChange={set('doctorName')} />
            </div>
            <div>
              <label style={lbl}>DOCTOR PHONE</label>
              <input style={inp} placeholder="+251 911 000 000" value={form.doctorPhone} onChange={set('doctorPhone')} />
            </div>
          </div>

          {/* Notes */}
          <div>
            <label style={lbl}>NOTES FROM CALL</label>
            <textarea rows={2} style={{ ...inp, resize: 'vertical' }}
              placeholder="Any details mentioned on the call…"
              value={form.notes} onChange={set('notes')} />
          </div>

          {/* Delivery Type — so the receptionist knows before accepting */}
          <div>
            <label style={lbl}>DELIVERY TYPE</label>
            <div style={{ display: 'flex', gap: 10 }}>
              {[
                { value: 'NORMAL',  label: 'Normal',  icon: MdLocalShipping },
                { value: 'EXPRESS', label: 'Express', icon: MdBolt },
              ].map(opt => (
                <button key={opt.value} type="button"
                  onClick={() => setForm(prev => ({ ...prev, deliveryType: opt.value }))}
                  style={{
                    flex: 1, display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 8,
                    padding: '9px 14px', borderRadius: 8, cursor: 'pointer',
                    border: `2px solid ${form.deliveryType === opt.value ? (opt.value === 'EXPRESS' ? 'var(--amber)' : 'var(--blue)') : 'var(--border)'}`,
                    background: form.deliveryType === opt.value ? (opt.value === 'EXPRESS' ? 'rgba(240,165,0,0.08)' : 'var(--blue-dim, var(--brand-tint))') : 'var(--surface)',
                  }}>
                  <opt.icon size={16} color={form.deliveryType === opt.value ? (opt.value === 'EXPRESS' ? 'var(--amber)' : 'var(--blue)') : 'var(--text-2)'} />
                  <span style={{ fontSize: 13, fontWeight: 700, color: form.deliveryType === opt.value ? (opt.value === 'EXPRESS' ? 'var(--amber)' : 'var(--blue)') : 'var(--text-1)' }}>
                    {opt.label}
                  </span>
                </button>
              ))}
            </div>
          </div>

          {/* Self drop-off — clinic brings the impression in themselves, no driver needed */}
          <div>
            <label style={{ display: 'flex', alignItems: 'center', gap: 8, cursor: 'pointer', padding: '9px 10px', borderRadius: 8, border: `1.5px solid ${form.selfDropOff ? 'var(--accent)' : 'var(--border)'}`, background: form.selfDropOff ? 'var(--accent-dim)' : 'var(--surface-2)' }}>
              <input type="checkbox" checked={form.selfDropOff}
                onChange={e => setForm(prev => ({ ...prev, selfDropOff: e.target.checked, assignToExecutiveId: e.target.checked ? '' : prev.assignToExecutiveId }))} />
              <div>
                <div style={{ fontSize: 13, fontWeight: 700, color: form.selfDropOff ? 'var(--accent)' : 'var(--text-1)', display: 'flex', alignItems: 'center', gap: 6 }}><MdInventory2 size={15} /> Self Drop-off by Clinic</div>
                <div style={{ fontSize: 11, color: 'var(--text-3)' }}>Clinic is bringing the impression to the lab themselves — no delivery partner needed</div>
              </div>
            </label>
          </div>

          {/* Assign driver immediately */}
          <div style={{ opacity: form.selfDropOff ? 0.4 : 1, pointerEvents: form.selfDropOff ? 'none' : 'auto' }}>
            <label style={lbl}>ASSIGN PICKUP DRIVER (optional)</label>
            <select value={form.assignToExecutiveId} onChange={set('assignToExecutiveId')} style={inp} disabled={form.selfDropOff}>
              <option value="">— Assign later —</option>
              {executives.map(e => (
                <option key={e.id} value={e.id}>
                  {e.name}{e.station ? ` · ${e.station}` : ''}{e.zone?.name ? ` · ${e.zone.name} zone` : ''} · {e.assignedDeliveries?.length || 0} active jobs
                </option>
              ))}
            </select>
          </div>

          <div style={{ display: 'flex', gap: 10, marginTop: 4 }}>
            <button className="btn btn-ghost" onClick={onClose} disabled={saving}>Cancel</button>
            <button className="btn btn-primary" style={{ flex: 1, justifyContent: 'center' }} onClick={submit} disabled={saving}>
              {saving ? 'Placing…' : <><MdCall className="mi" size={15} /> Place Phone Order</>}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}

// ── All Cases tab ─────────────────────────────────────────
// Unlike the workflow tabs above (driven by /dispatch/queue, which only
// covers active cases + cases delivered today), this hits the general
// /cases endpoint directly — full history, any status, own pagination —
// so Dispatch can look up an older delivered/cancelled/on-hold case that
// has already dropped out of the live queue.
const ALL_CASES_PAGE_SIZE = 20;
const ALL_CASES_STATUS_FILTERS = [
  { label: 'All Statuses',    value: '' },
  { label: 'Awaiting Pickup', value: 'PENDING_PICKUP' },
  { label: 'Pickup Assigned', value: 'PICKUP_ASSIGNED' },
  { label: 'Accepted',        value: 'CASE_ACCEPTED' },
  { label: 'CAD/CAM',         value: 'DESIGNING' },
  { label: 'Manufacturing',   value: 'MILLING_SINTERING' },
  { label: 'Ceramic',         value: 'CERAMIC_LAYERING' },
  { label: 'Quality Check',   value: 'QUALITY_CHECK' },
  { label: 'Ready to Ship',   value: 'READY_TO_DISPATCH' },
  { label: 'Out for Delivery',value: 'OUT_FOR_DELIVERY' },
  { label: 'Delivered',       value: 'DELIVERED' },
  { label: 'On Hold',         value: 'ON_HOLD' },
  { label: 'Remake',          value: 'REMAKE' },
  { label: 'Cancelled',       value: 'CANCELLED' },
  { label: 'Under Review',    value: 'UNDER_REVIEW' },
  { label: 'Rejected',        value: 'REJECTED' },
];

// A case Dispatch is allowed to delete — mirrors the server-side guard in
// DELETE /cases/:id exactly, so this button never shows where it would 403.
const isDeletableByDispatch = (c) =>
  !c.caseNumber && ['PENDING_PICKUP', 'PICKUP_ASSIGNED', 'CANCELLED'].includes(c.status);

function AllCasesTab() {
  const [search,   setSearch]   = useState('');
  const [status,   setStatus]   = useState('');
  const [clinicId, setClinicId] = useState('');
  const [dateFrom, setDateFrom] = useState('');
  const [dateTo,   setDateTo]   = useState('');
  const [page,     setPage]     = useState(1);
  const [viewCaseId, setViewCaseId] = useState(null);
  const [exporting, setExporting]   = useState(false);
  const [deleteTarget, setDeleteTarget] = useState(null);
  const [deleting, setDeleting]         = useState(false);
  const queryClient = useQueryClient();

  const { data: clinicList = [] } = useQuery({
    queryKey: ['clinics'],
    queryFn: () => api.get('/clinics').then(r => r.data),
    staleTime: 5 * 60_000,
  });
  const clinicOptions = [{ value: '', label: 'All Clinics' }, ...clinicList.map(c => ({ value: c.id, label: c.name }))];

  const queryParams = () => {
    const p = { limit: ALL_CASES_PAGE_SIZE, page };
    if (search)   p.search   = search;
    if (status)   p.status   = status;
    if (clinicId) p.clinicId = clinicId;
    if (dateFrom) p.dateFrom = dateFrom;
    if (dateTo)   p.dateTo   = dateTo;
    return p;
  };

  const { data, isLoading } = useQuery({
    queryKey: ['dispatch', 'all-cases', search, status, clinicId, dateFrom, dateTo, page],
    queryFn: () => api.get('/cases', { params: queryParams() }).then(r => r.data),
    staleTime: 20_000,
    keepPreviousData: true,
  });

  const cases      = data?.cases || [];
  const pagination = data?.pagination || {};

  const resetFilters = () => {
    setSearch(''); setStatus(''); setClinicId(''); setDateFrom(''); setDateTo(''); setPage(1);
  };
  const hasFilters = search || status || clinicId || dateFrom || dateTo;

  const exportExcel = async () => {
    setExporting(true);
    try {
      await downloadExport('/cases/export', queryParams(), `all-cases_${todayLocal()}.xlsx`);
    } catch {
      toast.error('Export failed');
    } finally {
      setExporting(false);
    }
  };

  const handleDelete = async () => {
    if (!deleteTarget) return;
    setDeleting(true);
    try {
      await api.delete(`/cases/${deleteTarget.id}`);
      toast.success('Order deleted');
      setDeleteTarget(null);
      queryClient.invalidateQueries({ queryKey: ['dispatch', 'all-cases'] });
    } catch (err) {
      toast.error(err.response?.data?.error || 'Could not delete order');
    } finally {
      setDeleting(false);
    }
  };

  return (
    <>
      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 10, alignItems: 'flex-end', marginBottom: 16 }}>
        <FilterBar
          search={search} onSearch={v => { setSearch(v); setPage(1); }}
          dateFrom={dateFrom} onDateFrom={v => { setDateFrom(v); setPage(1); }}
          dateTo={dateTo} onDateTo={v => { setDateTo(v); setPage(1); }}
          placeholder="Clinic, case no., patient…"
          style={{ flex: '1 1 auto', marginBottom: 0 }}
        />
        <div>
          <div style={{ fontSize: 10, fontWeight: 700, color: 'var(--text-3)', marginBottom: 3, letterSpacing: 0.4 }}>STATUS</div>
          <select value={status} onChange={e => { setStatus(e.target.value); setPage(1); }}
            style={{ padding: '7px 10px', fontSize: 13, borderRadius: 8, border: '1px solid var(--border)', background: 'var(--surface)', minWidth: 150 }}>
            {ALL_CASES_STATUS_FILTERS.map(f => <option key={f.value} value={f.value}>{f.label}</option>)}
          </select>
        </div>
        <div>
          <div style={{ fontSize: 10, fontWeight: 700, color: 'var(--text-3)', marginBottom: 3, letterSpacing: 0.4 }}>CLINIC</div>
          <SearchableSelect value={clinicId} onChange={v => { setClinicId(v); setPage(1); }} options={clinicOptions} placeholder="All Clinics" />
        </div>
        {hasFilters && (
          <button className="btn btn-ghost btn-sm" onClick={resetFilters} style={{ color: 'var(--red)' }}>✕ Clear</button>
        )}
        <button className="btn btn-ghost btn-sm" onClick={exportExcel} disabled={exporting} style={{ marginLeft: 'auto', whiteSpace: 'nowrap' }}>
          {exporting ? 'Exporting…' : <><MdAssignment className="mi" size={14} /> Export Excel</>}
        </button>
      </div>

      <div className="card">
        <div className="table-wrap">
          {isLoading ? (
            <div style={{ textAlign: 'center', color: 'var(--text-3)', padding: 60 }}>Loading cases…</div>
          ) : cases.length === 0 ? (
            <div className="empty-state">
              <div className="empty-icon mi"><MdAssignment size={32} /></div>
              <div className="empty-title">No cases found</div>
              <p>Try adjusting the search or filters.</p>
            </div>
          ) : (
            <table>
              <thead>
                <tr>
                  <th>Case #</th><th>Clinic</th><th>Patient</th><th>Work Type</th>
                  <th>Status</th><th>Payment</th><th>Order Date</th><th>Delivered</th><th>Actions</th>
                </tr>
              </thead>
              <tbody>
                {cases.map(c => (
                  <tr key={c.id}>
                    <td style={{ fontFamily: 'DM Mono, monospace', fontSize: 12 }}>{c.caseNumber || '—'}</td>
                    <td style={{ fontWeight: 600 }}>
                      {c.clinic?.name}
                      {c.clinic?.station && <div style={{ fontSize: 11, fontWeight: 400, color: 'var(--text-3)' }}>{c.clinic.station}{c.clinic?.zone?.name && ` · ${c.clinic.zone.name}`}</div>}
                    </td>
                    <td>{c.patientName}</td>
                    <td style={{ fontSize: 13 }}>{c.workType}</td>
                    <td><StatusBadge status={c.status} /></td>
                    <td><PaymentBadge status={c.paymentStatus} isExcluded={c.clinic?.isExcluded} isRemake={c.remake} /></td>
                    <td style={{ fontSize: 12, color: 'var(--text-3)' }}>{c.createdAt ? format(new Date(c.createdAt), 'dd MMM yyyy') : '—'}</td>
                    <td style={{ fontSize: 12, color: 'var(--text-3)' }}>{c.deliveryDate ? format(new Date(c.deliveryDate), 'dd MMM yyyy') : '—'}</td>
                    <td>
                      <div style={{ display: 'flex', gap: 5, flexWrap: 'wrap' }}>
                        <button className="btn btn-ghost btn-sm" onClick={() => setViewCaseId(c.id)}>View</button>
                        <button className="btn btn-ghost btn-sm" disabled={!c.qrCodeUrl}
                          title={c.qrCodeUrl ? 'Print production label' : 'No QR code on this case yet'}
                          onClick={() => printCaseLabel(c)}>
                          <MdAssignment className="mi" size={13} /> Label
                        </button>
                        {isDeletableByDispatch(c) && (
                          <button className="btn btn-ghost btn-sm" style={{ color: 'var(--red)' }}
                            title="Delete this order permanently"
                            onClick={() => setDeleteTarget(c)}>
                            <MdDelete className="mi" size={13} /> Delete
                          </button>
                        )}
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>
        {pagination.totalPages > 1 && (
          <Pagination
            page={page} totalPages={pagination.totalPages}
            total={pagination.total} pageSize={ALL_CASES_PAGE_SIZE}
            onPrev={() => setPage(p => p - 1)}
            onNext={() => setPage(p => p + 1)}
          />
        )}
      </div>

      {viewCaseId && <CaseDetailModal caseId={viewCaseId} onClose={() => setViewCaseId(null)} />}
      {deleteTarget && (
        <DeleteOrderConfirmModal
          caseData={deleteTarget}
          deleting={deleting}
          onConfirm={handleDelete}
          onClose={() => setDeleteTarget(null)}
        />
      )}
    </>
  );
}

// ── Main Dispatch Dashboard ───────────────────────────────
export default function DispatchDashboard() {
  const navigate     = useNavigate();
  const { user, logout } = useAuth();
  const queryClient  = useQueryClient();

  const [tab, setTab]           = useState('place-order');
  const [open, setOpen]         = useState(false);
  const [search, setSearch]     = useState('');
  const [dateFrom, setDateFrom] = useState('');
  const [dateTo, setDateTo]     = useState('');
  const [assignModal, setAssignModal]     = useState(null);
  const [payModal, setPayModal]           = useState(null);
  const [cancelModal, setCancelModal]     = useState(null); // case being cancelled (not picked up)
  const [deleteModal, setDeleteModal]     = useState(null); // case being deleted
  const [cancelling, setCancelling]       = useState(false);
  const [deleting, setDeleting]           = useState(false);
  const [phoneOrderOpen, setPhoneOrderOpen] = useState(false);
  const [processing, setProcessing]       = useState(false);
  const [todayOrders, setTodayOrders]     = useState(null);  // drill-down for Orders Today
  const [loadingToday, setLoadingToday]   = useState(false);

  // ── Data ────────────────────────────────────────────────
  const { data: summary = {}, refetch: refetchSummary } = useQuery({
    queryKey: ['dispatch', 'summary'],
    queryFn: () => api.get('/dispatch/summary').then(r => r.data),
    staleTime: 20_000,
    refetchInterval: 30_000,
  });

  const { data: allCases = [], refetch: refetchQueue } = useQuery({
    queryKey: ['dispatch', 'queue'],
    queryFn: () => api.get('/dispatch/queue').then(r => r.data),
    staleTime: 15_000,
    refetchInterval: 20_000,
  });

  const { data: executives = [] } = useQuery({
    queryKey: ['dispatch', 'executives'],
    queryFn: () => api.get('/dispatch/executives').then(r => r.data),
    staleTime: 60_000,
  });

  const { data: millingCases = [], refetch: refetchMilling } = useQuery({
    queryKey: ['dispatch', 'milling'],
    queryFn: () => api.get('/dispatch/milling').then(r => r.data),
    staleTime: 20_000,
    refetchInterval: 30_000,
  });

  const refetchAll = () => { refetchQueue(); refetchSummary(); refetchMilling(); };

  const openTodayOrders = async () => {
    if (todayOrders !== null) { setTodayOrders(null); return; } // toggle off
    setLoadingToday(true);
    const today = todayLocal();
    try {
      const res = await api.get('/cases', { params: { dateFrom: today, dateTo: today, limit: 200 } });
      setTodayOrders(res.data.cases ?? []);
    } catch { setTodayOrders([]); }
    finally { setLoadingToday(false); }
  };

  // ── Filtering ────────────────────────────────────────────
  const applyFilters = (list) => {
    const q = search.toLowerCase();
    const from = dateFrom ? new Date(dateFrom) : null;
    const to   = dateTo   ? (() => { const d = new Date(dateTo); d.setHours(23,59,59,999); return d; })() : null;
    return list.filter(c => {
      if (q && !c.clinic?.name?.toLowerCase().includes(q) &&
               !c.caseNumber?.toLowerCase().includes(q) &&
               !c.patientName?.toLowerCase().includes(q)) return false;
      if (from && new Date(c.createdAt) < from) return false;
      if (to   && new Date(c.createdAt) > to)   return false;
      return true;
    });
  };

  const filtered = useMemo(() => applyFilters(allCases), [allCases, search, dateFrom, dateTo]);
  const milling  = useMemo(() => applyFilters(millingCases), [millingCases, search, dateFrom, dateTo]);

  const placeOrder        = filtered.filter(c => c.status === 'PENDING_PICKUP');
  const pickupInProgress  = filtered.filter(c => c.status === 'PICKUP_ASSIGNED' && c.assignedDelivery);

  // ── FINAL DEFINITION (locked) ─────────────────────────────
  // Trusted-partner clinics (clinic.isExcluded) are billed later on a
  // consolidated cycle, not per case — their cases never get an individual
  // paymentStatus of VERIFIED, so they must skip the payment gate entirely
  // or they'd sit in "Ready for Delivery" forever with no way to dispatch.
  // Remake cases decided FREE at Operation Manager review (remakeStatus ===
  // 'REMAKE_FREE') skip it for the same reason: nothing is owed. A case
  // still PENDING_REVIEW is deliberately NOT included — its price isn't
  // final yet, so it shouldn't be dispatched or payment-requested either
  // (see the disabled Request Payment button below). A REDO_CHARGED case
  // (remakeStatus === 'REDO_CHARGED') is also NOT included — it owes 50%
  // of the original and goes through the normal payment flow like any
  // other case.
  //
  // `c.remake === true && c.remakeStatus == null` grandfathers in the ~100
  // legacy cases flagged remake before this remakeStatus field existed —
  // they predate the review workflow and were already treated as
  // payment-clear, so this preserves that instead of retroactively
  // requiring payment on old, already-completed cases.
  const isPaymentClear = (c) =>
    c.paymentStatus === 'VERIFIED' ||
    c.clinic?.isExcluded ||
    c.remakeStatus === 'REMAKE_FREE' ||
    (c.remake === true && c.remakeStatus == null);

  // Ready for Delivery  = QC passed → READY_TO_DISPATCH, payment NOT yet verified
  //   These orders just left QC. Finance still needs to request/confirm payment.
  //   Action: Request Payment
  const readyDelivery = filtered.filter(c =>
    c.status === 'READY_TO_DISPATCH' &&
    !isPaymentClear(c)
  );

  // Ready for Dispatch  = READY_TO_DISPATCH + payment VERIFIED (or trusted partner)
  //   Payment confirmed (or clinic bills later). Case can be physically dispatched.
  //   Action: Assign delivery driver
  const readyDispatch = filtered.filter(c =>
    c.status === 'READY_TO_DISPATCH' &&
    isPaymentClear(c)
  );

  const enRoute   = filtered.filter(c => c.status === 'OUT_FOR_DELIVERY');
  const delivered = filtered.filter(c => c.status === 'DELIVERED');

  const tabCount = {
    'place-order':       placeOrder.length,
    'pickup-progress':   pickupInProgress.length,
    'in-milling':        milling.length,
    'ready-delivery':    readyDelivery.length,
    'ready-dispatch':    readyDispatch.length,
    'en-route':          enRoute.length,
    'delivered':         delivered.length,
  };

  // ── Actions ──────────────────────────────────────────────
  const handleAssign = async (executiveId) => {
    if (!assignModal || !executiveId) return;
    setProcessing(true);
    try {
      if (assignModal.mode === 'pickup') {
        await api.post(`/dispatch/${assignModal.case.id}/assign-pickup`, { executiveId });
        toast.success('Pickup driver assigned!');
      } else if (assignModal.mode === 'reassign') {
        // Case is already OUT_FOR_DELIVERY — just swap the driver, no status change.
        await api.post(`/dispatch/${assignModal.case.id}/assign`, { executiveId });
        toast.success('Driver reassigned!');
      } else {
        await api.post(`/dispatch/${assignModal.case.id}/send-out`, { executiveId });
        toast.success('Case dispatched for delivery!');
      }
      setAssignModal(null);
      refetchAll();
    } catch (err) {
      toast.error(err.response?.data?.error || 'Assignment failed');
    } finally {
      setProcessing(false);
    }
  };

  const [selfDropOffId, setSelfDropOffId] = useState(null);
  const handleSelfDropOff = async (c) => {
    if (!window.confirm(`Confirm ${c.clinic?.name || 'the clinic'} is dropping off this case themselves — no delivery partner will be assigned.`)) return;
    setSelfDropOffId(c.id);
    try {
      await api.post(`/dispatch/${c.id}/self-dropoff`);
      toast.success('Marked as self drop-off — now awaiting receptionist acceptance');
      refetchAll();
    } catch (err) {
      toast.error(err.response?.data?.error || 'Could not record self drop-off');
    } finally {
      setSelfDropOffId(null);
    }
  };

  const [selfPickupId, setSelfPickupId] = useState(null);
  const handleSelfPickup = async (c) => {
    if (!window.confirm(`Confirm ${c.clinic?.name || 'the clinic'} is picking up this case themselves — no delivery partner will be assigned. This marks the case as delivered.`)) return;
    setSelfPickupId(c.id);
    try {
      await api.post(`/dispatch/${c.id}/self-pickup`);
      toast.success('Marked as self pickup — case delivered');
      refetchAll();
    } catch (err) {
      toast.error(err.response?.data?.error || 'Could not record self pickup');
    } finally {
      setSelfPickupId(null);
    }
  };

  const handleCancelPickup = async (reason) => {
    if (!cancelModal || !reason?.trim()) return;
    setCancelling(true);
    try {
      await api.post(`/dispatch/${cancelModal.id}/cancel-pickup`, { reason });
      toast.success('Marked as cancelled — not picked up');
      setCancelModal(null);
      refetchAll();
      queryClient.invalidateQueries({ queryKey: ['dispatch', 'all-cases'] });
    } catch (err) {
      toast.error(err.response?.data?.error || 'Could not cancel pickup');
    } finally {
      setCancelling(false);
    }
  };

  const handleDeleteOrder = async () => {
    if (!deleteModal) return;
    setDeleting(true);
    try {
      await api.delete(`/cases/${deleteModal.id}`);
      toast.success('Order deleted');
      setDeleteModal(null);
      refetchAll();
      queryClient.invalidateQueries({ queryKey: ['dispatch', 'all-cases'] });
    } catch (err) {
      toast.error(err.response?.data?.error || 'Could not delete order');
    } finally {
      setDeleting(false);
    }
  };

  const initials = user?.name?.split(' ').map(n => n[0]).join('').toUpperCase().slice(0, 2) || 'DS';

  // Each tab carries a workflow `group` used to section the sidebar nav,
  // matching how Reception/Finance group their nav under section labels.
  const TABS = [
    { id: 'place-order',      label: 'Place Order',        icon: MdAssignment,    group: 'Pickup',     sub: 'Awaiting pickup'        },
    { id: 'pickup-progress',  label: 'Pickup In Progress', icon: MdTwoWheeler,    group: 'Pickup',     sub: 'Driver collecting'      },
    { id: 'in-milling',       label: 'In Milling',         icon: MdSettings,      group: 'Production', sub: 'At milling stage'       },
    { id: 'ready-delivery',   label: 'Ready for Delivery', icon: MdInventory2,    group: 'Delivery',   sub: 'QC done · awaiting pay' },
    { id: 'ready-dispatch',   label: 'Ready for Dispatch', icon: MdLocalShipping, group: 'Delivery',   sub: 'Paid/trusted · assign driver' },
    { id: 'en-route',         label: 'En Route',           icon: MdDirectionsBike,group: 'Delivery',   sub: 'Out for delivery'       },
    { id: 'live-tracking',    label: 'Live Tracking',      icon: MdMap,           group: 'Delivery',   sub: 'Drivers sharing location' },
    { id: 'delivered',        label: 'Delivered',          icon: MdCheckCircle,   group: 'Completed',  sub: 'Done'                   },
    { id: 'all-cases',        label: 'All Cases',          icon: MdSearch,        group: 'Overview',   sub: 'Full history · any status' },
  ];
  const NAV_GROUPS = ['Overview', 'Pickup', 'Production', 'Delivery', 'Completed'];

  // ── Sidebar nav (grouped by workflow stage, matching the rest of the app) ──
  const SidebarNav = ({ close }) => (
    <nav className="sidebar-nav">
      {NAV_GROUPS.map(group => (
        <div key={group}>
          <div className="nav-section-label">{group}</div>
          {TABS.filter(t => t.group === group).map(t => (
            <button key={t.id}
              className={`nav-item${tab === t.id ? ' active' : ''}`}
              onClick={() => { setTab(t.id); setTodayOrders(null); if (close) close(); }}
              style={{ flexDirection: 'column', alignItems: 'flex-start', gap: 3 }}
            >
              <div style={{ display: 'flex', alignItems: 'center', gap: 8, width: '100%' }}>
                <t.icon className="mi" size={16} />
                <span style={{ flex: 1 }}>{t.label}</span>
                {tabCount[t.id] > 0 && <span className="badge-count">{tabCount[t.id]}</span>}
              </div>
              {t.sub && <div style={{ fontSize: 10, color: tab === t.id ? 'rgba(255,255,255,0.65)' : 'var(--text-3)', paddingLeft: 24 }}>{t.sub}</div>}
            </button>
          ))}
        </div>
      ))}
    </nav>
  );

  // ── KPI pipeline — one card per stage, in workflow order, colour-coded ──────
  const PIPELINE = [
    { tab: 'place-order',     label: 'Pending Pickup',     icon: MdAssignment,    count: placeOrder.length,      hint: 'Needs driver',     color: 'var(--red)', bg: '#FEF2F2' },
    { tab: 'pickup-progress', label: 'Pickup In Progress', icon: MdTwoWheeler,    count: pickupInProgress.length, hint: 'Driver en route',  color: '#2563EB', bg: 'var(--brand-tint)' },
    { tab: 'in-milling',      label: 'In Milling',         icon: MdSettings,      count: milling.length,           hint: 'In production',    color: '#0891B2', bg: '#ECFEFF' },
    { tab: 'ready-delivery',  label: 'Ready for Delivery', icon: MdInventory2,    count: readyDelivery.length,    hint: 'Awaiting payment', color: 'var(--amber)', bg: '#FFFBEB' },
    { tab: 'ready-dispatch',  label: 'Ready for Dispatch', icon: MdLocalShipping, count: readyDispatch.length,    hint: 'Payment cleared', color: 'var(--green)', bg: '#F0FDF4' },
    { tab: 'en-route',        label: 'En Route',           icon: MdDirectionsBike,count: enRoute.length,          hint: 'Out for delivery', color: 'var(--purple)', bg: 'var(--purple-dim)' },
    { tab: 'delivered',       label: 'Delivered',          icon: MdCheckCircle,   count: delivered.length,        hint: 'Completed',        color: 'var(--green)', bg: '#F0FDF4' },
  ];

  return (
    <div className="app">
      {/* Mobile topbar */}
      <div className="mobile-topbar">
        <button className="hamburger-topbar" onClick={() => setOpen(true)} aria-label="Open menu">☰</button>
        <span className="mobile-topbar-title" style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
          {(() => { const Icon = TABS.find(t => t.id === tab)?.icon; return Icon ? <Icon className="mi" size={16} /> : null; })()}
          {TABS.find(t => t.id === tab)?.label}
        </span>
        <div className="live-dot" />
      </div>

      <div className={`drawer-overlay${open ? ' open' : ''}`} onClick={() => setOpen(false)} />
      <div className={`drawer${open ? ' open' : ''}`}>
        <div className="drawer-logo">
          <img src="/logo.png" alt="Ye-Almaz" style={{ width: 44, height: 44, borderRadius: '50%', objectFit: 'cover', marginBottom: 6, border: '2px solid rgba(255,255,255,0.15)', backgroundColor: '#fff' }} />
          <div className="lab-name">Ye-Almaz Dental Lab</div>
          <span className="role-badge" style={{ background: 'rgba(59,130,246,0.15)', color: '#3B82F6' }}>Dispatch</span>
        </div>
        <SidebarNav close={() => setOpen(false)} />
        <div className="drawer-footer">
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, marginBottom: 10 }}><LeaveRequestButton /></div>
          <div className="user-info">
            <div className="user-avatar" style={{ background: '#3B82F6', color: '#fff' }}>{initials}</div>
            <div><div className="user-name">{user?.name}</div><div className="user-role">Dispatch</div></div>
            <ThemeToggle />
            <button className="logout-btn" onClick={logout} title="Logout">⏻</button>
          </div>
        </div>
      </div>

      <aside className="sidebar">
        <div className="sidebar-logo">
          <SidebarToggle />
          <img src="/logo.png" alt="Ye-Almaz" style={{ width: 52, height: 52, borderRadius: '50%', objectFit: 'cover', marginBottom: 6, border: '2px solid rgba(255,255,255,0.15)', backgroundColor: '#fff' }} />
          <div className="lab-name">Ye-Almaz Dental Lab</div>
          <span className="role-badge" style={{ background: 'rgba(59,130,246,0.15)', color: '#3B82F6' }}>Dispatch</span>
        </div>
        <SidebarNav />
        <div className="sidebar-footer">
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, marginBottom: 10 }}><LeaveRequestButton /></div>
          <div className="user-info">
            <div className="user-avatar" style={{ background: '#3B82F6', color: '#fff' }}>{initials}</div>
            <div><div className="user-name">{user?.name}</div><div className="user-role">Dispatch</div></div>
            <ThemeToggle />
            <button className="logout-btn" onClick={logout} title="Logout">⏻</button>
          </div>
        </div>
      </aside>

      <main className="main">
        {/* Topbar */}
        <div className="topbar topbar--desktop-only">
          <button className="hamburger-topbar" style={{ display: 'none' }} onClick={() => setOpen(true)}>☰</button>
          <div className="topbar-title" style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            {(() => { const Icon = TABS.find(t => t.id === tab)?.icon; return Icon ? <Icon className="mi" size={18} /> : null; })()}
            {TABS.find(t => t.id === tab)?.label}
          </div>
          <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 12, color: 'var(--text-3)' }}>
              <div className="live-dot" /> Live · {user?.name?.split(' ')[0]}
            </div>
          </div>
        </div>

        <div className="content">
          {/* ── Analytical Dashboard header — Orders Today headline + drill-down ── */}
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10, flexWrap: 'wrap', marginBottom: 14 }}>
            <div style={{ display: 'flex', alignItems: 'baseline', gap: 12 }}>
              <h2 style={{ fontSize: 16, fontWeight: 700, color: 'var(--text-1)' }}>Analytical Dashboard</h2>
              <span style={{ fontSize: 13, color: 'var(--text-3)' }}>
                Today: <strong style={{ color: 'var(--blue)' }}>{summary.totalToday ?? '—'}</strong> orders placed
              </span>
            </div>
            <button className="btn btn-ghost btn-sm" onClick={openTodayOrders}
              style={{ borderColor: todayOrders !== null ? 'var(--blue)' : 'var(--border)', color: 'var(--blue)' }}>
              {loadingToday ? 'Loading…' : todayOrders !== null ? '▲ Hide today' : <><MdAssignment className="mi" size={14} /> View all today ↗</>}
            </button>
          </div>

          {tab !== 'all-cases' && (
          <>
           {/* ── Search / filter bar ── */}
          <div style={{ marginBottom: 16 }}>
            <FilterBar
              search={search} onSearch={setSearch}
              dateFrom={dateFrom} onDateFrom={setDateFrom}
              dateTo={dateTo} onDateTo={setDateTo}
              placeholder="Clinic, case no., patient…"
            />
          </div>

          {/* ── KPI pipeline — workflow stages left → right, colour-coded ── */}
          <div className="stats-grid" style={{ gridTemplateColumns: 'repeat(7, minmax(0, 1fr))', marginBottom: 20 }}>
            {PIPELINE.map(s => (
              <div key={s.tab} className="stat-card"
                style={{ cursor: 'pointer', borderTop: `3px solid ${s.color}`, outline: tab === s.tab ? `2px solid ${s.color}` : 'none', outlineOffset: 2 }}
                onClick={() => { setTab(s.tab); setTodayOrders(null); }}>
                <div className="stat-icon" style={{ background: s.bg, color: s.color }}><s.icon size={18} /></div>
                <div className="stat-label">{s.label}</div>
                <div className="stat-value" style={{ color: s.color }}>{s.count}</div>
                <div className="stat-sub" style={{ color: s.color, fontWeight: 600 }}>{s.hint} ↗</div>
              </div>
            ))}
          </div>

          {/* ── Today's Orders drill-down panel ── */}
          {todayOrders !== null && (
            <div className="card" style={{ marginBottom: 16, border: '2px solid var(--blue)', borderRadius: 12 }}>
              <div className="card-header" style={{ background: 'var(--blue)', color: '#fff', borderRadius: '10px 10px 0 0' }}>
                <div style={{ fontWeight: 700, display: 'flex', alignItems: 'center', gap: 8 }}><MdAssignment className="mi" size={16} /> All Orders Today ({todayOrders.length})</div>
                <button onClick={() => setTodayOrders(null)}
                  style={{ background: 'rgba(255,255,255,0.2)', border: 'none', color: '#fff', width: 28, height: 28, borderRadius: '50%', cursor: 'pointer', display: 'flex', alignItems: 'center', justifyContent: 'center' }}><MdClose size={15} /></button>
              </div>
              <div className="table-wrap">
                {todayOrders.length === 0 ? (
                  <div className="empty-state"><div className="empty-title">No cases registered today</div></div>
                ) : (
                  <table>
                    <thead>
                      <tr>
                        <Th>Case #</Th><Th>Clinic</Th><Th>Patient</Th><Th>Work Type</Th>
                        <Th>Units</Th><Th style={{ textAlign: 'right' }}>Amount</Th><Th>Status</Th><Th>Payment</Th>
                      </tr>
                    </thead>
                    <tbody>
                      {todayOrders.map(c => (
                        <tr key={c.id}>
                          <Td><span className="case-number">{c.caseNumber || '—'}</span></Td>
                          <Td style={{ fontWeight: 600 }}>
                            {c.clinic?.name}
                            {c.clinic?.station && <div style={{ fontSize: 11, fontWeight: 400, color: 'var(--text-3)', display: 'flex', alignItems: 'center', gap: 2 }}><MdLocationOn size={11} /> {c.clinic.station}{c.clinic?.zone?.name && ` · ${c.clinic.zone.name}`}</div>}
                          </Td>
                          <Td><span className="patient-name">{c.patientName}</span></Td>
                          <Td style={{ fontSize: 12 }}>{c.workType}</Td>
                          <Td style={{ textAlign: 'center' }}>{c.units ?? '—'}</Td>
                          <Td style={{ textAlign: 'right', fontWeight: 700, color: 'var(--green)' }}>{ETB(c.payment?.amount ?? c.totalAmount)}</Td>
                          <Td><span style={{ fontSize: 11, fontWeight: 600, padding: '2px 8px', borderRadius: 20, background: 'var(--surface-2)', color: 'var(--text-2)' }}>{c.status?.replace(/_/g,' ')}</span></Td>
                          <Td><PaymentBadge status={c.paymentStatus} /></Td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                )}
              </div>
            </div>
          )}
          </>
          )}

          {/* ── TAB: All Cases (full history, any status) ── */}
          {tab === 'all-cases' && <AllCasesTab />}

          {/* ── TAB: Place Order (PENDING_PICKUP) ── */}
          {tab === 'place-order' && (
            <div className="card">
              <div className="card-header">
                <div className="card-title" style={{ display: 'flex', alignItems: 'center', gap: 6 }}><MdAssignment className="mi" size={15} /> Place Order — Client Orders Awaiting Pickup</div>
                <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
                  <button
                    className="btn btn-primary btn-sm"
                    onClick={() => setPhoneOrderOpen(true)}
                    style={{ whiteSpace: 'nowrap' }}
                  >
                    <MdCall className="mi" size={14} /> Phone Order
                  </button>
                  <span style={{ fontSize: 12, color: 'var(--text-3)' }}>{placeOrder.length} pending</span>
                  <ExportMenu
                    data={placeOrder}
                    columns={[
                      { header: 'Clinic Name', value: c => c.clinic?.name },
                      { header: 'Location',    value: c => c.clinic?.address ?? '' },
                      { header: 'Contact',     value: c => c.clinic?.phone ?? '' },
                      { header: 'Case #',      value: c => c.caseNumber },
                      { header: 'Patient',     value: c => c.patientName },
                      { header: 'Registered',  value: c => format(new Date(c.createdAt), 'dd MMM yyyy') },
                    ]}
                    filename="place-order"
                    title="Place Order — Impression Pickups"
                  />
                </div>
              </div>
              <div className="table-wrap">
                {placeOrder.length === 0 ? (
                  <div className="empty-state">
                    <div className="empty-icon mi"><MdCelebration size={32} /></div>
                    <div className="empty-title">No orders waiting for pickup</div>
                    <p>Orders placed by clinics through the app (and phone orders) appear here. Assign a driver to go collect the impression.</p>
                  </div>
                ) : (
                  <table>
                    <thead>
                      <tr>
                        <Th>Clinic Name</Th>
                        <Th>Location</Th>
                        <Th>Contact</Th>
                        <Th>Case #</Th>
                        <Th>Patient</Th>
                        <Th>Registered</Th>
                        <Th>Assign</Th>
                      </tr>
                    </thead>
                    <tbody>
                      {placeOrder.map(c => (
                        <tr key={c.id}>
                          <Td style={{ fontWeight: 600 }}>
                            {c.clinic?.name}
                            {c.clinic?.station && <div style={{ fontSize: 11, fontWeight: 400, color: 'var(--text-3)', display: 'flex', alignItems: 'center', gap: 2 }}><MdLocationOn size={11} /> {c.clinic.station}{c.clinic?.zone?.name && ` · ${c.clinic.zone.name}`}</div>}
                          </Td>
                          <Td style={{ fontSize: 12, color: 'var(--text-2)' }}>
                            {c.clinic?.address ? <span style={{ display: 'inline-flex', alignItems: 'center', gap: 3 }}><MdLocationOn size={12} /> {c.clinic.address}</span> : '—'}
                          </Td>
                          <Td style={{ fontSize: 12 }}>{c.clinic?.phone || '—'}</Td>
                          <Td><span className="case-number">{c.caseNumber}</span></Td>
                          <Td><span className="patient-name">{c.patientName}</span></Td>
                          <Td style={{ fontSize: 12, color: 'var(--text-3)' }}>
                            {format(new Date(c.createdAt), 'dd MMM yyyy')}
                          </Td>
                          <Td>
                            <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                              <button
                                className="btn btn-sm"
                                style={{ background: '#FFF7ED', color: '#EA580C', border: '1px solid #FDBA74', whiteSpace: 'nowrap' }}
                                onClick={() => setAssignModal({ case: c, mode: 'pickup' })}
                              >
                                <MdTwoWheeler className="mi" size={14} /> Assign Pickup
                              </button>
                              <button
                                className="btn btn-sm"
                                style={{ background: 'var(--brand-tint)', color: 'var(--accent)', border: '1px solid #BFDBFE', whiteSpace: 'nowrap' }}
                                onClick={() => handleSelfDropOff(c)}
                                disabled={selfDropOffId === c.id}
                                title="Clinic is bringing the case in themselves"
                              >
                                {selfDropOffId === c.id ? '…' : <><MdInventory2 className="mi" size={14} /> Self Drop-off</>}
                              </button>
                              <button
                                className="btn btn-ghost btn-sm"
                                style={{ whiteSpace: 'nowrap' }}
                                onClick={() => setCancelModal(c)}
                                title="Clinic cancelled — not picked up"
                              >
                                <MdBlock className="mi" size={14} /> Cancel
                              </button>
                              <button
                                className="btn btn-ghost btn-sm"
                                style={{ whiteSpace: 'nowrap', color: 'var(--red)' }}
                                onClick={() => setDeleteModal(c)}
                                title="Delete this order permanently"
                              >
                                <MdDelete className="mi" size={14} /> Delete
                              </button>
                            </div>
                          </Td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                )}
              </div>
            </div>
          )}

          {/* ── TAB: Pickup In Progress (PICKUP_ASSIGNED + driver) ── */}
          {tab === 'pickup-progress' && (
            <div className="card">
              <div style={{ padding: '10px 18px 0', background: '#F0FDF4', borderRadius: '10px 10px 0 0' }}>
                <div style={{ fontSize: 12, color: '#166534', fontWeight: 600, paddingBottom: 10, display: 'flex', alignItems: 'center', gap: 6 }}>
                  <MdTwoWheeler className="mi" size={14} /> A driver has been assigned to collect the impression from the clinic. Once collected, the case will appear on the Receptionist dashboard for acceptance.
                </div>
              </div>
              <div className="card-header">
                <div className="card-title" style={{ display: 'flex', alignItems: 'center', gap: 6 }}><MdTwoWheeler className="mi" size={15} /> Pickup In Progress</div>
                <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
                  <span style={{ fontSize: 12, color: 'var(--text-3)' }}>{pickupInProgress.length} in transit</span>
                  <ExportMenu
                    data={pickupInProgress}
                    columns={[
                      { header: 'Clinic Name', value: c => c.clinic?.name },
                      { header: 'Location',    value: c => c.clinic?.address ?? '' },
                      { header: 'Contact',     value: c => c.clinic?.phone ?? '' },
                      { header: 'Case #',      value: c => c.caseNumber ?? '' },
                      { header: 'Patient',     value: c => c.patientName },
                      { header: 'Driver',      value: c => c.assignedDelivery?.name ?? '' },
                      { header: 'Registered',  value: c => format(new Date(c.createdAt), 'dd MMM yyyy') },
                    ]}
                    filename="pickup-in-progress"
                    title="Pickup In Progress"
                  />
                </div>
              </div>
              <div className="table-wrap">
                {pickupInProgress.length === 0 ? (
                  <div className="empty-state">
                    <div className="empty-icon mi"><MdCheckCircle size={32} /></div>
                    <div className="empty-title">No pickups in progress</div>
                    <p>Cases where a driver has been assigned to collect the impression will appear here. Assign a driver from the Place Order tab to see them here.</p>
                  </div>
                ) : (
                  <table>
                    <thead>
                      <tr>
                        <Th>Clinic Name</Th>
                        <Th>Location</Th>
                        <Th>Contact</Th>
                        <Th>Case #</Th>
                        <Th>Patient</Th>
                        <Th>Driver</Th>
                        <Th>Registered</Th>
                        <Th>Actions</Th>
                      </tr>
                    </thead>
                    <tbody>
                      {pickupInProgress.map(c => (
                        <tr key={c.id}>
                          <Td style={{ fontWeight: 600 }}>
                            {c.clinic?.name}
                            {c.clinic?.station && <div style={{ fontSize: 11, fontWeight: 400, color: 'var(--text-3)', display: 'flex', alignItems: 'center', gap: 2 }}><MdLocationOn size={11} /> {c.clinic.station}{c.clinic?.zone?.name && ` · ${c.clinic.zone.name}`}</div>}
                          </Td>
                          <Td style={{ fontSize: 12, color: 'var(--text-2)' }}>
                            {c.clinic?.address ? <span style={{ display: 'inline-flex', alignItems: 'center', gap: 3 }}><MdLocationOn size={12} /> {c.clinic.address}</span> : '—'}
                          </Td>
                          <Td style={{ fontSize: 12 }}>{c.clinic?.phone || '—'}</Td>
                          <Td><span className="case-number">{c.caseNumber || '—'}</span></Td>
                          <Td><span className="patient-name">{c.patientName}</span></Td>
                          <Td style={{ fontSize: 12, fontWeight: 600, color: 'var(--accent)', display: 'flex', alignItems: 'center', gap: 4 }}>
                            <MdTwoWheeler size={13} /> {c.assignedDelivery?.name?.replace('Yealmaz Delivery Executive ', 'Driver ')}
                          </Td>
                          <Td style={{ fontSize: 12, color: 'var(--text-3)' }}>
                            {format(new Date(c.createdAt), 'dd MMM yyyy')}
                          </Td>
                          <Td>
                            <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                              <button
                                className="btn btn-ghost btn-sm"
                                onClick={() => setAssignModal({ case: c, mode: 'pickup' })}
                                title="Reassign to a different driver"
                              >
                                <MdAutorenew className="mi" size={14} /> Reassign
                              </button>
                              <button
                                className="btn btn-ghost btn-sm"
                                onClick={() => setCancelModal(c)}
                                title="Clinic cancelled — not picked up"
                              >
                                <MdBlock className="mi" size={14} /> Cancel
                              </button>
                              <button
                                className="btn btn-ghost btn-sm"
                                style={{ color: 'var(--red)' }}
                                onClick={() => setDeleteModal(c)}
                                title="Delete this order permanently"
                              >
                                <MdDelete className="mi" size={14} /> Delete
                              </button>
                            </div>
                          </Td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                )}
              </div>
            </div>
          )}

          {/* ── TAB: In Milling (MILLING_SINTERING) — informational only ── */}
          {tab === 'in-milling' && (
            <div className="card">
              <div style={{ padding: '10px 18px 0', background: '#ECFEFF', borderRadius: '10px 10px 0 0' }}>
                <div style={{ fontSize: 12, color: '#0E7490', fontWeight: 600, paddingBottom: 10, display: 'flex', alignItems: 'center', gap: 6 }}>
                  <MdSettings className="mi" size={14} /> These cases have <strong>been scanned at the Milling / Sintering department</strong> and are still in production — informational only, no dispatch action needed yet. “Now at” shows where each one is. They move to Ready for Delivery once QC passes.
                </div>
              </div>
              <div className="card-header">
                <div className="card-title" style={{ display: 'flex', alignItems: 'center', gap: 6 }}><MdSettings className="mi" size={15} /> In Milling <span style={{ fontSize: 12, color: '#0891B2', fontWeight: 600, marginLeft: 6 }}>— At Production Stage</span></div>
                <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
                  <span style={{ fontSize: 12, color: 'var(--text-3)' }}>{milling.length} cases</span>
                  <ExportMenu
                    data={milling}
                    columns={[
                      { header: 'Clinic Name', value: c => c.clinic?.name },
                      { header: 'Patient',     value: c => c.patientName },
                      { header: 'Case No.',    value: c => c.caseNumber },
                      { header: 'Product',     value: c => c.workType },
                      { header: 'Unit',        value: c => c.units ?? '' },
                      { header: 'Zone',        value: c => c.clinic?.zone?.name ?? '' },
                      { header: 'Due Date',    value: c => c.dueDate ? format(new Date(c.dueDate), 'dd MMM yyyy') : '' },
                      { header: 'Now at',      value: c => String(c.status || '').replace(/_/g, ' ') },
                    ]}
                    filename="in-milling"
                    title="In Milling"
                  />
                </div>
              </div>
              <div className="table-wrap">
                {milling.length === 0 ? (
                  <div className="empty-state">
                    <div className="empty-icon mi"><MdSettings size={32} /></div>
                    <div className="empty-title">No cases have been scanned at milling</div>
                    <p>Cases will show up here as soon as the lab scans them into the Milling / Sintering department.</p>
                  </div>
                ) : (
                  <table>
                    <thead>
                      <tr>
                        <Th>Clinic Name</Th>
                        <Th>Patient</Th>
                        <Th>Case No.</Th>
                        <Th>Product</Th>
                        <Th>Unit</Th>
                        <Th>Zone</Th>
                        <Th>Due Date</Th>
                        <Th>Reached Milling</Th>
                        <Th>Now at</Th>
                      </tr>
                    </thead>
                    <tbody>
                      {milling.map(c => {
                        const stage = c.stages?.[0];
                        return (
                          <tr key={c.id}>
                            <Td style={{ fontWeight: 600 }}>
                            {c.clinic?.name}
                            {c.clinic?.station && <div style={{ fontSize: 11, fontWeight: 400, color: 'var(--text-3)', display: 'flex', alignItems: 'center', gap: 2 }}><MdLocationOn size={11} /> {c.clinic.station}{c.clinic?.zone?.name && ` · ${c.clinic.zone.name}`}</div>}
                          </Td>
                            <Td><span className="patient-name">{c.patientName}</span></Td>
                            <Td><span className="case-number">{c.caseNumber || '—'}</span></Td>
                            <Td style={{ fontSize: 12 }}>{c.workType}</Td>
                            <Td style={{ textAlign: 'center' }}>{c.units ?? '—'}</Td>
                            <Td style={{ fontSize: 12 }}>{c.clinic?.zone?.name || '—'}</Td>
                            <Td style={{ fontSize: 12, color: 'var(--text-3)' }}>{c.dueDate ? format(new Date(c.dueDate), 'dd MMM yyyy') : '—'}</Td>
                            <Td style={{ fontSize: 12, color: 'var(--text-3)' }}>{stage ? format(new Date(stage.scannedAt), 'dd MMM yyyy, h:mm a') : '—'}</Td>
                            <Td><StatusBadge status={c.status} /></Td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                )}
              </div>
            </div>
          )}

          {/* ── TAB: Ready for Delivery (QC done, payment NOT yet verified) ── */}
          {tab === 'ready-delivery' && (
            <div className="card">
              <div style={{ padding: '10px 18px 0', background: 'var(--amber-dim)', borderRadius: '10px 10px 0 0' }}>
                <div style={{ fontSize: 12, color: 'var(--amber)', fontWeight: 600, paddingBottom: 10, display: 'flex', alignItems: 'center', gap: 6 }}>
                  <MdInventory2 className="mi" size={14} /> These cases <strong>passed QC and are complete</strong> — payment has not yet been requested or verified. Use "Request Payment" to notify the clinic.
                </div>
              </div>
              <div className="card-header">
                <div className="card-title" style={{ display: 'flex', alignItems: 'center', gap: 6 }}><MdInventory2 className="mi" size={15} /> Ready for Delivery <span style={{ fontSize: 12, color: 'var(--amber)', fontWeight: 600, marginLeft: 6 }}>— Awaiting Payment</span></div>
                <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
                  <span style={{ fontSize: 12, color: 'var(--text-3)' }}>{readyDelivery.length} cases</span>
                  <ExportMenu
                    data={readyDelivery}
                    columns={[
                      { header: 'Clinic Name',    value: c => c.clinic?.name },
                      { header: 'Patient',        value: c => c.patientName },
                      { header: 'Case No.',       value: c => c.caseNumber },
                      { header: 'Product',        value: c => c.workType },
                      { header: 'Unit',           value: c => c.units ?? '' },
                      { header: 'Total Value(Br)',value: c => c.payment?.amount ?? c.totalAmount ?? '' },
                      { header: 'Payment',        value: c => c.paymentStatus },
                    ]}
                    filename="ready-for-delivery"
                    title="Ready for Delivery"
                  />
                </div>
              </div>
              <div className="table-wrap">
                {readyDelivery.length === 0 ? (
                  <div className="empty-state">
                    <div className="empty-icon mi"><MdCelebration size={32} /></div>
                    <div className="empty-title">No cases awaiting payment</div>
                    <p>Cases appear here after passing QC. Request payment from the clinic before dispatching.</p>
                  </div>
                ) : (
                  <table>
                    <thead>
                      <tr>
                        <Th>Clinic Name</Th>
                        <Th>Patient</Th>
                        <Th>Case No.</Th>
                        <Th>Product</Th>
                        <Th>Unit</Th>
                        <Th>Total Value</Th>
                        <Th>Payment</Th>
                        <Th>Request Payment</Th>
                      </tr>
                    </thead>
                    <tbody>
                      {readyDelivery.map(c => {
                        const amount = c.payment?.amount ?? c.totalAmount;
                        const pendingReview = c.remakeStatus === 'PENDING_REVIEW';
                        const canRequest = !pendingReview && !['PAYMENT_REQUESTED','SCREENSHOT_UPLOADED','VERIFIED'].includes(c.paymentStatus);
                        return (
                          <tr key={c.id}>
                            <Td style={{ fontWeight: 600 }}>
                            {c.clinic?.name}
                            {c.clinic?.station && <div style={{ fontSize: 11, fontWeight: 400, color: 'var(--text-3)', display: 'flex', alignItems: 'center', gap: 2 }}><MdLocationOn size={11} /> {c.clinic.station}{c.clinic?.zone?.name && ` · ${c.clinic.zone.name}`}</div>}
                          </Td>
                            <Td><span className="patient-name">{c.patientName}</span></Td>
                            <Td><span className="case-number">{c.caseNumber}</span></Td>
                            <Td style={{ fontSize: 12 }}>{c.workType}</Td>
                            <Td style={{ textAlign: 'center' }}>{c.units ?? '—'}</Td>
                            <Td style={{ fontWeight: 700, color: 'var(--green)' }}>{ETB(amount)}</Td>
                            <Td><PaymentBadge status={c.paymentStatus} /></Td>
                            <Td>
                              {pendingReview ? (
                                <span style={{ fontSize: 11.5, fontWeight: 600, color: 'var(--red)', whiteSpace: 'nowrap' }} title="Amount isn't final until the Operation Manager decides Remake vs Redo">
                                  <MdAutorenew className="mi" size={13} style={{ marginRight: 3, verticalAlign: -2 }} /> Awaiting Review
                                </span>
                              ) : canRequest ? (
                                <button
                                  className="btn btn-sm"
                                  style={{ background: 'var(--brand-tint)', color: 'var(--brand)', border: '1px solid #BFDBFE', whiteSpace: 'nowrap' }}
                                  onClick={() => setPayModal(c)}
                                >
                                  <MdCreditCard className="mi" size={14} /> Request
                                </button>
                              ) : (
                                <span style={{ fontSize: 12, color: 'var(--text-3)' }}>—</span>
                              )}
                            </Td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                )}
              </div>
            </div>
          )}

          {/* ── TAB: Ready for Dispatch (READY_TO_DISPATCH + payment VERIFIED or trusted partner) ── */}
          {tab === 'ready-dispatch' && (
            <div className="card">
              <div style={{ padding: '10px 18px 0', background: 'var(--green-dim)', borderRadius: '10px 10px 0 0' }}>
                <div style={{ fontSize: 12, color: '#166534', fontWeight: 600, paddingBottom: 10, display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                  <MdCheckCircle className="mi" size={14} /> Payment is <strong>verified</strong> (or the clinic is a <MdHandshake size={13} /> trusted partner billed later) for these cases — assign a delivery driver to dispatch them to the clinic at any time.
                </div>
              </div>
              <div className="card-header">
                <div className="card-title" style={{ display: 'flex', alignItems: 'center', gap: 6 }}><MdLocalShipping className="mi" size={15} /> Ready for Dispatch <span style={{ fontSize: 12, color: 'var(--green)', fontWeight: 600, marginLeft: 6 }}>— Payment Verified / Trusted Partner</span></div>
                <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
                  <span style={{ fontSize: 12, color: 'var(--text-3)' }}>{readyDispatch.length} cases</span>
                  <ExportMenu
                    data={readyDispatch}
                    columns={[
                      { header: 'Clinic Name',    value: c => c.clinic?.name },
                      { header: 'Location',       value: c => c.clinic?.address ?? '' },
                      { header: 'Contact',        value: c => c.clinic?.phone ?? '' },
                      { header: 'Case #',         value: c => c.caseNumber },
                      { header: 'Patient',        value: c => c.patientName },
                      { header: 'Due Date',       value: c => c.dueDate ? format(new Date(c.dueDate), 'dd MMM yyyy') : '' },
                      { header: 'Payment Status', value: c => c.paymentStatus },
                    ]}
                    filename="ready-for-dispatch"
                    title="Ready for Dispatch"
                  />
                </div>
              </div>
              <div className="table-wrap">
                {readyDispatch.length === 0 ? (
                  <div className="empty-state">
                    <div className="empty-icon mi"><MdCelebration size={32} /></div>
                    <div className="empty-title">No cases cleared for dispatch</div>
                    <p>Cases move here once Finance verifies payment. They can then be assigned a driver and dispatched to the clinic.</p>
                  </div>
                ) : (
                  <table>
                    <thead>
                      <tr>
                        <Th>Clinic Name</Th>
                        <Th>Location</Th>
                        <Th>Contact</Th>
                        <Th>Case #</Th>
                        <Th>Patient</Th>
                        <Th>Due</Th>
                        <Th>Payment Status</Th>
                        <Th>Assign</Th>
                      </tr>
                    </thead>
                    <tbody>
                      {readyDispatch.map(c => {
                        const overdue = c.dueDate && new Date(c.dueDate) < new Date();
                        return (
                          <tr key={c.id}>
                            <Td style={{ fontWeight: 600 }}>
                            {c.clinic?.name}
                            {c.clinic?.station && <div style={{ fontSize: 11, fontWeight: 400, color: 'var(--text-3)', display: 'flex', alignItems: 'center', gap: 2 }}><MdLocationOn size={11} /> {c.clinic.station}{c.clinic?.zone?.name && ` · ${c.clinic.zone.name}`}</div>}
                          </Td>
                            <Td style={{ fontSize: 12, color: 'var(--text-2)' }}>
                              {c.clinic?.address ? <span style={{ display: 'inline-flex', alignItems: 'center', gap: 3 }}><MdLocationOn size={12} /> {c.clinic.address}</span> : '—'}
                            </Td>
                            <Td style={{ fontSize: 12 }}>{c.clinic?.phone || '—'}</Td>
                            <Td><span className="case-number">{c.caseNumber}</span></Td>
                            <Td><span className="patient-name">{c.patientName}</span></Td>
                            <Td style={{ fontSize: 12, color: overdue ? 'var(--red)' : 'var(--text-3)', fontWeight: overdue ? 700 : 400 }}>
                              {c.dueDate ? format(new Date(c.dueDate), 'dd MMM') : '—'}
                              {overdue ? ' ⚠' : ''}
                            </Td>
                            <Td><PaymentBadge status={c.paymentStatus} isExcluded={c.clinic?.isExcluded} isRemake={c.remake} /></Td>
                            <Td>
                              <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                              <button
                                className="btn btn-primary btn-sm"
                                style={{ whiteSpace: 'nowrap' }}
                                onClick={() => setAssignModal({ case: c, mode: 'send-out' })}
                              >
                                <MdLocalShipping className="mi" size={14} /> Dispatch
                              </button>
                              <button
                                className="btn btn-ghost btn-sm"
                                style={{ whiteSpace: 'nowrap' }}
                                onClick={() => handleSelfPickup(c)}
                                disabled={selfPickupId === c.id}
                                title="Clinic is collecting this case in person"
                              >
                                {selfPickupId === c.id ? '…' : <><MdPerson className="mi" size={14} /> Self Pickup</>}
                              </button>
                              </div>
                            </Td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                )}
              </div>
            </div>
          )}

          {/* ── TAB: En Route (OUT_FOR_DELIVERY) ── */}
          {tab === 'en-route' && (
            <div className="card">
              <div className="card-header">
                <div className="card-title" style={{ display: 'flex', alignItems: 'center', gap: 6 }}><MdDirectionsBike className="mi" size={15} /> En Route — Out for Delivery</div>
                <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
                  <span style={{ fontSize: 12, color: 'var(--text-3)' }}>{enRoute.length} cases</span>
                  <ExportMenu
                    data={enRoute}
                    columns={[
                      { header: 'Clinic Name',    value: c => c.clinic?.name },
                      { header: 'Location',       value: c => c.clinic?.address ?? '' },
                      { header: 'Contact',        value: c => c.clinic?.phone ?? '' },
                      { header: 'Case #',         value: c => c.caseNumber },
                      { header: 'Patient',        value: c => c.patientName },
                      { header: 'Product',        value: c => c.workType },
                      { header: 'Units',          value: c => c.units ?? '' },
                      { header: 'Total Value(Br)',value: c => c.payment?.amount ?? c.totalAmount ?? '' },
                      { header: 'Payment Status', value: c => c.paymentStatus },
                      { header: 'Driver',         value: c => c.assignedDelivery?.name ?? '' },
                    ]}
                    filename="en-route"
                    title="En Route — Out for Delivery"
                  />
                </div>
              </div>
              <div className="table-wrap">
                {enRoute.length === 0 ? (
                  <div className="empty-state">
                    <div className="empty-icon mi"><MdCelebration size={32} /></div>
                    <div className="empty-title">No cases out for delivery</div>
                    <p>Cases dispatched to a driver will appear here.</p>
                  </div>
                ) : (
                  <table>
                    <thead>
                      <tr>
                        <Th>Clinic Name</Th>
                        <Th>Location</Th>
                        <Th>Contact</Th>
                        <Th>Case #</Th>
                        <Th>Patient</Th>
                        <Th>Product</Th>
                        <Th>Units</Th>
                        <Th style={{ textAlign: 'right' }}>Total Value</Th>
                        <Th>Payment</Th>
                        <Th>Driver</Th>
                      </tr>
                    </thead>
                    <tbody>
                      {enRoute.map(c => {
                        const amount = c.payment?.amount ?? c.totalAmount;
                        return (
                          <tr key={c.id}>
                            <Td style={{ fontWeight: 600 }}>
                            {c.clinic?.name}
                            {c.clinic?.station && <div style={{ fontSize: 11, fontWeight: 400, color: 'var(--text-3)', display: 'flex', alignItems: 'center', gap: 2 }}><MdLocationOn size={11} /> {c.clinic.station}{c.clinic?.zone?.name && ` · ${c.clinic.zone.name}`}</div>}
                          </Td>
                            <Td style={{ fontSize: 12, color: 'var(--text-2)' }}>{c.clinic?.address ? <span style={{ display: 'inline-flex', alignItems: 'center', gap: 3 }}><MdLocationOn size={12} /> {c.clinic.address}</span> : '—'}</Td>
                            <Td style={{ fontSize: 12 }}>{c.clinic?.phone || '—'}</Td>
                            <Td><span className="case-number">{c.caseNumber}</span></Td>
                            <Td><span className="patient-name">{c.patientName}</span></Td>
                            <Td style={{ fontSize: 12 }}>{c.workType}</Td>
                            <Td style={{ textAlign: 'center' }}>{c.units ?? '—'}</Td>
                            <Td style={{ textAlign: 'right', fontWeight: 700, color: 'var(--green)' }}>{ETB(amount)}</Td>
                            <Td><PaymentBadge status={c.paymentStatus} /></Td>
                            <Td>
                              <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                                {c.assignedDelivery ? (
                                  <span style={{ fontSize: 12, fontWeight: 600, color: 'var(--accent)', display: 'inline-flex', alignItems: 'center', gap: 4 }}>
                                    <MdPerson size={13} /> {c.assignedDelivery.name.replace('Yealmaz Delivery Executive ', 'Driver ')}
                                  </span>
                                ) : <span style={{ color: 'var(--text-3)' }}>—</span>}
                                <button
                                  className="btn btn-ghost btn-sm"
                                  style={{ whiteSpace: 'nowrap' }}
                                  title="Reassign to a different driver"
                                  onClick={() => setAssignModal({ case: c, mode: 'reassign' })}
                                >
                                  <MdAutorenew className="mi" size={13} /> Reassign
                                </button>
                              </div>
                            </Td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                )}
              </div>
            </div>
          )}

          {/* ── TAB: Delivered ── */}
          {tab === 'delivered' && (
            <div className="card">
              <div className="card-header">
                <div className="card-title" style={{ display: 'flex', alignItems: 'center', gap: 6 }}><MdCheckCircle className="mi" size={15} /> Delivered</div>
                <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
                  <span style={{ fontSize: 12, color: 'var(--text-3)' }}>{delivered.length} cases</span>
                  <ExportMenu
                    data={delivered}
                    columns={[
                      { header: 'Clinic Name',     value: c => c.clinic?.name },
                      { header: 'Patient',         value: c => c.patientName },
                      { header: 'Scan No.',        value: c => c.caseNumber },
                      { header: 'Product',         value: c => c.workType },
                      { header: 'Unit',            value: c => c.units ?? '' },
                      { header: 'Total Value(Br)', value: c => c.payment?.amount ?? c.totalAmount ?? '' },
                      { header: 'Payment Status',  value: c => c.paymentStatus },
                      { header: 'Delivery Status', value: () => 'Delivered' },
                    ]}
                    filename="delivered"
                    title="Delivered Cases"
                  />
                </div>
              </div>
              <div className="table-wrap">
                {delivered.length === 0 ? (
                  <div className="empty-state">
                    <div className="empty-icon mi"><MdCelebration size={32} /></div>
                    <div className="empty-title">No deliveries yet today</div>
                  </div>
                ) : (
                  <table>
                    <thead>
                      <tr>
                        <Th>Clinic Name</Th>
                        <Th>Patient</Th>
                        <Th>Scan No.</Th>
                        <Th>Product</Th>
                        <Th>Unit</Th>
                        <Th>Total Value</Th>
                        <Th>Payment Status</Th>
                        <Th>Delivery Status</Th>
                      </tr>
                    </thead>
                    <tbody>
                      {delivered.map(c => {
                        const amount = c.payment?.amount ?? c.totalAmount;
                        return (
                          <tr key={c.id}>
                            <Td style={{ fontWeight: 600 }}>
                            {c.clinic?.name}
                            {c.clinic?.station && <div style={{ fontSize: 11, fontWeight: 400, color: 'var(--text-3)', display: 'flex', alignItems: 'center', gap: 2 }}><MdLocationOn size={11} /> {c.clinic.station}{c.clinic?.zone?.name && ` · ${c.clinic.zone.name}`}</div>}
                          </Td>
                            <Td><span className="patient-name">{c.patientName}</span></Td>
                            <Td><span className="case-number">{c.caseNumber}</span></Td>
                            <Td style={{ fontSize: 12 }}>{c.workType}</Td>
                            <Td style={{ textAlign: 'center' }}>{c.units ?? '—'}</Td>
                            <Td style={{ fontWeight: 700, color: 'var(--green)' }}>{ETB(amount)}</Td>
                            <Td><PaymentBadge status={c.paymentStatus} /></Td>
                            <Td>
                              <span style={{ fontSize: 12, fontWeight: 700, padding: '3px 10px', borderRadius: 20, background: 'var(--green-dim)', color: 'var(--green)', display: 'inline-flex', alignItems: 'center', gap: 4 }}>
                                <MdCheckCircle size={13} /> Delivered
                              </span>
                            </Td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                )}
              </div>
            </div>
          )}

          {/* ── TAB: Live Tracking ── */}
          {tab === 'live-tracking' && (
            <div className="card">
              <div className="card-header">
                <div className="card-title" style={{ display: 'flex', alignItems: 'center', gap: 6 }}><MdMap className="mi" size={15} /> Live Tracking</div>
              </div>
              <div style={{ padding: 16 }}>
                <p style={{ fontSize: 13, color: 'var(--text-2)', marginBottom: 14, maxWidth: 640 }}>
                  Delivery agents who've turned on location sharing from their own portal — updates live, no refresh needed.
                </p>
                <LiveTrackingMap />
              </div>
            </div>
          )}
        </div>
      </main>

      {/* Assign modal */}
      {assignModal && (
        <AssignModal
          caseData={assignModal.case}
          executives={executives}
          mode={assignModal.mode}
          onConfirm={handleAssign}
          onClose={() => setAssignModal(null)}
          loading={processing}
        />
      )}

      {/* Payment modal */}
      {payModal && (
        <PaymentModal
          caseData={payModal}
          onClose={() => setPayModal(null)}
          onSuccess={() => { setPayModal(null); refetchAll(); queryClient.invalidateQueries({ queryKey: ['dispatch'] }); }}
        />
      )}

      {/* Phone Order modal */}
      {phoneOrderOpen && (
        <PhoneOrderModal
          executives={executives}
          onClose={() => setPhoneOrderOpen(false)}
          onSuccess={() => { setPhoneOrderOpen(false); refetchAll(); setTab('place-order'); }}
        />
      )}

      {/* Cancel pickup modal — clinic cancelled, never picked up */}
      {cancelModal && (
        <CancelPickupModal
          caseData={cancelModal}
          loading={cancelling}
          onConfirm={handleCancelPickup}
          onClose={() => setCancelModal(null)}
        />
      )}

      {/* Delete order modal */}
      {deleteModal && (
        <DeleteOrderConfirmModal
          caseData={deleteModal}
          deleting={deleting}
          onConfirm={handleDeleteOrder}
          onClose={() => setDeleteModal(null)}
        />
      )}
    </div>
  );
}
