import React, { useEffect, useState } from 'react'
import { QrCode, Smartphone, Trash2, X } from 'lucide-react'
import { useT, useUiLang } from '../utils/useUiLang'
import type { PhoneLinkStatus } from '../../../shared/phone-link-status'

const fill = (text: string, vars: Record<string, string | number>): string =>
  Object.entries(vars).reduce((s, [k, v]) => s.split(`{${k}}`).join(String(v)), text)

function useNow(active: boolean): number {
  const [now, setNow] = useState(Date.now())
  useEffect(() => {
    if (!active) return
    const id = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(id)
  }, [active])
  return now
}

/** Capri Mobile: turn the link on, show the pairing QR, see and forget the paired phones */
export const PhonePanel: React.FC = () => {
  const t = useT()
  const lang = useUiLang()
  const [status, setStatus] = useState<PhoneLinkStatus | null>(null)
  const [busy, setBusy] = useState(false)
  const now = useNow(!!status?.pairing)

  useEffect(() => {
    void window.api.phoneLink.get().then(setStatus)
    return window.api.phoneLink.onStatus(setStatus)
  }, [])

  const run = async (fn: () => Promise<PhoneLinkStatus>): Promise<void> => {
    setBusy(true)
    try {
      setStatus(await fn())
    } finally {
      setBusy(false)
    }
  }

  if (!status) return <div className="p-5 text-[13px] text-[var(--cp-muted)]">...</div>

  const left = status.pairing ? Math.max(0, status.pairing.expiresAt - now) : 0
  const mmss = `${Math.floor(left / 60000)}:${String(Math.floor((left % 60000) / 1000)).padStart(2, '0')}`
  const when = (ts: number): string => new Date(ts).toLocaleString(lang, { dateStyle: 'medium', timeStyle: 'short' })
  const mainHost = status.hosts[0] || '?'

  return (
    <div className="flex flex-col h-full min-h-0">
      <div className="flex items-center px-5 py-3.5 border-b border-[var(--cp-red-line)] shrink-0">
        <span className="cp-title text-[18px] text-[var(--cp-red)] flex items-center gap-2">
          <Smartphone size={16} /> {t('phone_title')}
        </span>
      </div>
      <div className="cp-scroll flex-1 min-h-0 overflow-y-auto p-5 space-y-4">
        <p className="text-[13px] text-[var(--cp-muted)]">{t('phone_intro')}</p>

        <label className="flex items-start gap-2 text-[13px] text-stone-300 cursor-pointer select-none">
          <input
            type="checkbox"
            className="mt-0.5 accent-[var(--cp-red)]"
            checked={status.enabled}
            disabled={busy}
            onChange={(e) => void run(() => window.api.phoneLink.setEnabled(e.target.checked))}
          />
          <span>
            <span className="block font-semibold">{t('phone_enable')}</span>
            <span className="block text-[12px] text-[var(--cp-muted)]">{fill(t('phone_enableHelp'), { port: status.port })}</span>
          </span>
        </label>

        <div aria-live="polite" className="text-[12px] font-mono">
          {!status.enabled && <span className="text-[var(--cp-muted)]">{t('phone_off')}</span>}
          {status.enabled && status.running && <span className="text-cyan-300">{fill(t('phone_on'), { hosts: status.hosts.slice(0, 3).join(', ') || '?', port: status.port })}</span>}
          {status.enabled && status.error === 'port-busy' && <span className="text-red-400">{fill(t('phone_portBusy'), { port: status.port })}</span>}
          {status.enabled && status.error && status.error !== 'port-busy' && <span className="text-red-400">{fill(t('phone_error'), { error: status.error })}</span>}
        </div>

        {status.devices.length > 0 && (
          <div className="cp-cut border border-[#3c1c1d] bg-[#210f10] px-4 py-3 flex items-center gap-3">
            <Smartphone size={16} className={status.presence === 'phone' ? 'text-cyan-300 shrink-0' : 'text-[var(--cp-red)] shrink-0'} />
            <span className="flex-1 text-[14px] text-stone-200">{status.presence === 'phone' ? t('phone_wherePhone') : t('phone_wherePc')}</span>
            <button
              type="button"
              disabled={busy || (status.presence === 'pc' && !status.devices.some((d) => d.online))}
              onClick={() => void run(() => window.api.phoneLink.move(status.presence === 'phone' ? 'pc' : 'phone'))}
              className="cp-cut px-3 py-1.5 text-[12px] font-semibold bg-[#3c1c1d] border border-[#612f30] hover:bg-[#4a2223] text-white cursor-pointer disabled:opacity-40 disabled:cursor-default"
            >
              {status.presence === 'phone' ? t('phone_bringPc') : t('phone_sendPhone')}
            </button>
          </div>
        )}

        {status.pairing ? (
          <div className="cp-cut border border-[var(--cp-red)] bg-[#160a0b] p-4 flex gap-5 items-center">
            <img src={status.pairing.qr} alt="QR" className="w-[180px] h-[180px] shrink-0 [image-rendering:pixelated]" />
            <div className="min-w-0 flex-1 space-y-2">
              <p className="text-[13px] text-stone-200">{t('phone_pairHelp')}</p>
              <div>
                <span className="block text-[11px] uppercase tracking-[0.2em] text-[var(--cp-muted)] font-mono">{t('phone_code')}</span>
                <span className="block text-[30px] leading-none tracking-[0.25em] text-[var(--cp-red)] font-mono">{status.pairing.code}</span>
              </div>
              <p className="text-[12px] text-[var(--cp-muted)] font-mono">{fill(t('phone_expires'), { time: mmss })}</p>
              <p className="text-[12px] text-[var(--cp-muted)]">{fill(t('phone_manual'), { host: mainHost })}</p>
              <button
                type="button"
                onClick={() => void run(() => window.api.phoneLink.cancelPairing())}
                className="inline-flex items-center gap-1 text-[12px] text-stone-300 hover:text-white cursor-pointer"
              >
                <X size={13} /> {t('phone_cancel')}
              </button>
            </div>
          </div>
        ) : (
          <button
            type="button"
            disabled={busy}
            onClick={() => void run(() => window.api.phoneLink.startPairing())}
            className={`cp-cut w-full flex items-center gap-3 px-4 py-3 text-left border transition-colors bg-[#3c1c1d] border-[#612f30] hover:bg-[#4a2223] text-white ${busy ? 'opacity-50 cursor-wait' : 'cursor-pointer'}`}
          >
            <QrCode size={17} className="text-cp-400 shrink-0" />
            <span className="font-semibold text-[14px]">{t('phone_pair')}</span>
          </button>
        )}

        <div className="space-y-2">
          <span className="block text-[11px] uppercase tracking-[0.2em] text-[var(--cp-muted)] font-mono">{t('phone_devices')}</span>
          {status.devices.length === 0 && <p className="text-[13px] text-[var(--cp-muted)]">{t('phone_none')}</p>}
          {status.devices.map((d) => (
            <div key={d.id} className="cp-cut flex items-center gap-3 px-4 py-2.5 border border-[#3c1c1d] bg-[#210f10]">
              <Smartphone size={16} className={d.online ? 'text-cyan-300 shrink-0' : 'text-[var(--cp-muted)] shrink-0'} />
              <span className="min-w-0 flex-1">
                <span className="block text-[14px] text-stone-200 truncate">
                  {d.name} <span className="text-[11px] text-[var(--cp-muted)] font-mono uppercase">{d.platform}</span>
                </span>
                <span className={`block text-[12px] ${d.online ? 'text-cyan-300' : 'text-[var(--cp-muted)]'}`}>
                  {d.online ? t('phone_online') : fill(t('phone_lastSeen'), { when: when(d.lastSeen) })}
                </span>
              </span>
              <button
                type="button"
                onClick={() => void run(() => window.api.phoneLink.unpair(d.id))}
                title={t('phone_unpair')}
                className="inline-flex items-center gap-1 text-[12px] text-stone-400 hover:text-red-400 cursor-pointer"
              >
                <Trash2 size={13} /> {t('phone_unpair')}
              </button>
            </div>
          ))}
        </div>
      </div>
    </div>
  )
}
