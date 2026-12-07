import { PageHeader } from '@/components/ui'
import ScanPanel from '@/components/ScanPanel'
import LabelDesigner from '@/components/LabelDesigner'

/**
 * `/scan` — the standalone scanner. The same panel is embedded on the dashboard (Phase 11), so a
 * phone lands on the scanner without a detour; this route stays for bookmarks, deep links and the
 * nav item.
 *
 * Phase 12 FE-L: the label designer sits under the scanner (same column width, stacks on a phone),
 * so the person who just scanned a sticker is one scroll away from fixing what it prints.
 */
export default function ScanPage() {
  return (
    <>
      <PageHeader title="Scan" subtitle="Read a sticker, or type the code printed on it" />
      <ScanPanel heading={false} />
      <div className="mx-auto mt-6 max-w-3xl">
        <LabelDesigner />
      </div>
    </>
  )
}
