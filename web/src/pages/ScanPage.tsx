import { PageHeader } from '@/components/ui'
import ScanPanel from '@/components/ScanPanel'

/**
 * `/scan` — the standalone scanner. The same panel is embedded on the dashboard (Phase 11), so a
 * phone lands on the scanner without a detour; this route stays for bookmarks, deep links and the
 * nav item.
 */
export default function ScanPage() {
  return (
    <>
      <PageHeader title="Scan" subtitle="Read a sticker, or type the code printed on it" />
      <ScanPanel heading={false} />
    </>
  )
}
