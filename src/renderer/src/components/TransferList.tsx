import { Archive, ArrowDown, ArrowUp, FolderSearch, X } from 'lucide-react'
import { formatBytes } from '@shared/format'
import type { TransferInfo } from '@shared/types'
import { useT } from '../lib/useT'
import { useApp } from '../store/appStore'

/** What a row says at its right end: a percentage while bytes move, a size once they are there. */
function progressText(x: TransferInfo, pct: number): string {
  if (x.state === 'error') return '✖'
  if (x.state === 'cancelled') return '—'
  if (x.state === 'done') return formatBytes(x.total)
  // Nobody knows how big an archive gets; what is known is how big it is so far.
  if (x.direction === 'archive') return x.transferred > 0 ? formatBytes(x.transferred) : '…'
  return `${Math.round(pct * 100)}%`
}

export function TransferList({ tabId }: { tabId: string }) {
  const t = useT()
  const transfers = useApp((s) => s.transfers).filter((x) => x.tabId === tabId)
  const clear = useApp((s) => s.clearFinishedTransfers)
  if (transfers.length === 0) return null
  const recent = transfers.slice(-50).reverse()

  return (
    <div className="transfers">
      <div className="transfers-head">
        {t('transfers')} · {transfers.filter((x) => x.state === 'done').length}/{transfers.length}
        <button className="btn sm ghost" onClick={() => clear(tabId)}>
          {t('clearDone')}
        </button>
      </div>
      <div className="transfers-list">
        {recent.map((x) => {
          const pct = x.total > 0 ? Math.min(1, x.transferred / x.total) : x.state === 'done' ? 1 : 0
          const packing = x.direction === 'archive' && x.state === 'running'
          return (
            <div
              key={x.id}
              className={`transfer ${x.state} ${packing ? 'packing' : ''}`}
              title={x.error ?? (x.direction === 'archive' ? x.remotePath : `${x.remotePath} ⇄ ${x.localPath}`)}
            >
              {x.direction === 'archive' ? (
                <Archive size={13} className="pack" />
              ) : x.direction === 'upload' ? (
                <ArrowUp size={13} className="up" />
              ) : (
                <ArrowDown size={13} className="down" />
              )}
              <span className="truncate">{x.name}</span>
              <span className="pct">
                {progressText(x, pct)}
                {x.state === 'done' && x.direction === 'download' && (
                  <button
                    className="icon-btn sm"
                    style={{ marginLeft: 2, verticalAlign: 'middle' }}
                    title={t('showInFinder')}
                    onClick={() => void window.xmt.app.showInFolder(x.localPath)}
                  >
                    <FolderSearch size={12} />
                  </button>
                )}
                {packing && (
                  <button
                    className="icon-btn sm"
                    style={{ marginLeft: 2, verticalAlign: 'middle' }}
                    title={t('stopCompressing')}
                    onClick={() => void window.xmt.sftp.cancelArchive(x.id)}
                  >
                    <X size={12} />
                  </button>
                )}
              </span>
              <div className="bar">
                <i style={packing ? undefined : { transform: `scaleX(${pct})` }} />
              </div>
            </div>
          )
        })}
      </div>
    </div>
  )
}
