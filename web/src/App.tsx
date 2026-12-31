import { Navigate, Route, Routes } from 'react-router-dom'
import { HomeRedirect, RequireAuth, RequireRole } from '@/features/auth/auth'
import AppLayout from '@/components/layout/AppLayout'
import LoginPage from '@/pages/LoginPage'
import DashboardPage from '@/pages/DashboardPage'
import AssetListPage from '@/pages/assets/AssetListPage'
import PhoneAssignPage from '@/pages/phones/assign/PhoneAssignPage'
import AssetFormPage from '@/pages/assets/AssetFormPage'
import AssetDetailPage from '@/pages/assets/AssetDetailPage'
import AccountsPage from '@/pages/AccountsPage'
import EmployeesPage from '@/pages/EmployeesPage'
import EmployeeDetailPage from '@/pages/EmployeeDetailPage'
import AssignmentDetailPage from '@/pages/assignments/AssignmentDetailPage'
import AssignmentReceiptPage from '@/pages/assignments/AssignmentReceiptPage'
import ReturnPage from '@/pages/assignments/ReturnPage'
import MoveAssignmentPage from '@/pages/assignments/MoveAssignmentPage'
import ReturnRecordPage from '@/pages/assignments/ReturnRecordPage'
import ReturnReceiptPage from '@/pages/assignments/ReturnReceiptPage'
import AssetLabelsPage from '@/pages/assets/AssetLabelsPage'
import LabelTemplatePage from '@/pages/assets/LabelTemplatePage'
import AssignmentLabelPage from '@/pages/assignments/AssignmentLabelPage'
import ScanPage from '@/pages/ScanPage'
import GenericAssignPage from '@/pages/assignments/GenericAssignPage'
import { AssignmentsPage, DepartmentsPage, RoomsPage } from '@/pages/PeoplePages'
import CategoriesSettingsPage from '@/pages/settings/CategoriesSettingsPage'
import UsersSettingsPage from '@/pages/settings/UsersSettingsPage'
import LogsPage from '@/pages/settings/LogsPage'
import BackupPage from '@/pages/settings/BackupPage'
import ImportPage from '@/pages/import/ImportPage'
import PurgePage from '@/pages/settings/PurgePage'
import ReportsPage from '@/pages/reports/ReportsPage'
import { Forbidden, NotFound } from '@/pages/Placeholders'

export default function App() {
  return (
    <Routes>
      <Route path="/login" element={<LoginPage />} />
      <Route element={<RequireAuth />}>
        <Route element={<AppLayout />}>
          <Route index element={<HomeRedirect />} />
          <Route path="/dashboard" element={<DashboardPage />} />

          <Route path="/assets" element={<AssetListPage />} />
          <Route path="/scan" element={<ScanPage />} />
          <Route path="/assets/new" element={<RequireRole access="assets.new"><AssetFormPage /></RequireRole>} />
          <Route path="/assets/:id" element={<AssetDetailPage />} />
          <Route path="/assets/:id/timeline" element={<AssetDetailPage timelineOnly />} />
          <Route path="/assets/:id/edit" element={<RequireRole access="assets.edit"><AssetFormPage /></RequireRole>} />

          <Route path="/phones/assign" element={<RequireRole access="assets.new"><PhoneAssignPage /></RequireRole>} />

          <Route path="/assignments" element={<AssignmentsPage />} />
          <Route path="/assignments/new" element={<RequireRole access="assets.new"><GenericAssignPage /></RequireRole>} />
          <Route path="/assignments/:id" element={<AssignmentDetailPage />} />
          <Route path="/assignments/:id/return" element={<RequireRole access="assets.new"><ReturnPage /></RequireRole>} />
          <Route path="/assignments/:id/move" element={<RequireRole access="assets.new"><MoveAssignmentPage /></RequireRole>} />
          <Route path="/assignments/:id/return-record" element={<ReturnRecordPage />} />

          <Route path="/accounts" element={<RequireRole access="accounts"><AccountsPage /></RequireRole>} />
          <Route path="/employees" element={<EmployeesPage />} />
          <Route path="/employees/:id" element={<EmployeeDetailPage />} />
          <Route path="/rooms" element={<RequireRole access="rooms"><RoomsPage /></RequireRole>} />
                    <Route path="/departments" element={<RequireRole access="departments"><DepartmentsPage /></RequireRole>} />
                    <Route path="/reports" element={<RequireRole access="reports"><ReportsPage /></RequireRole>} />
          <Route path="/settings/categories" element={<RequireRole access="settings.categories"><CategoriesSettingsPage /></RequireRole>} />
          <Route path="/settings/users" element={<RequireRole access="settings.users"><UsersSettingsPage /></RequireRole>} />
          <Route path="/settings/logs" element={<RequireRole access="settings.logs"><LogsPage /></RequireRole>} />
          {/* Phase 14 FE-B — ADMIN only, but the page itself says so instead of redirecting (a
              non-admin may land here from a bookmark and deserves the reason, not "/forbidden"). */}
          <Route path="/settings/backup" element={<RequireRole access="settings.backup"><BackupPage /></RequireRole>} />
          {/* Phase 14 FE-X — same reasoning: ADMIN only, and the page says so instead of redirecting. */}
          <Route path="/settings/import" element={<RequireRole access="settings.import"><ImportPage /></RequireRole>} />
          {/* Phase 15 FE-A — deletes rows for good: ADMIN only, and the page explains it (no redirect). */}
          <Route path="/settings/purge" element={<RequireRole access="settings.purge"><PurgePage /></RequireRole>} />

          <Route path="/forbidden" element={<Forbidden />} />
          <Route path="*" element={<NotFound />} />
        </Route>
        {/* Mounted OUTSIDE AppLayout so nav/sidebar never enter the DOM on the receipt (clean A4 print). */}
        <Route path="/assignments/:id/receipt" element={<AssignmentReceiptPage />} />
        <Route path="/assignments/:id/return-receipt" element={<ReturnReceiptPage />} />
        {/* Phase 11: sticker sheets / single stickers, also outside the layout (no nav on paper). */}
        <Route path="/assets/labels" element={<AssetLabelsPage />} />
        <Route path="/assets/labels/template" element={<LabelTemplatePage />} />
        <Route path="/assignments/:id/label" element={<AssignmentLabelPage />} />
      </Route>
      <Route path="*" element={<Navigate to="/login" replace />} />
    </Routes>
  )
}
