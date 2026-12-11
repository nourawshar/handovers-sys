import { useMemo, useState } from 'react'
import { Navigate, useLocation, useNavigate } from 'react-router-dom'
import { useTranslation } from 'react-i18next'
import { useForm } from 'react-hook-form'
import { zodResolver } from '@hookform/resolvers/zod'
import { z } from 'zod'
import { Eye, EyeOff, ShieldCheck } from 'lucide-react'
import { useAuthStore } from '@/store/auth'
import { demoEnabled, signIn } from '@/features/auth/auth'
import { homeFor } from '@/lib/permissions'
import { ApiError } from '@/api/client'
import { ApiErrorBanner } from '@/components/ApiErrorBanner'
import { Button, Field, Input } from '@/components/ui'
import { LanguageSwitcher } from '@/i18n/LanguageSwitcher'
import { ThemeSwitcher } from '@/components/layout/ThemeSwitcher'

/**
 * Phase 13 — the language dropdown sits on the card and works *before* signing in: switching it
 * re-renders this page instantly and the choice is remembered for the next visit.
 */
export default function LoginPage() {
  const { t, i18n } = useTranslation('auth')
  const { user, status } = useAuthStore()
  const nav = useNavigate()
  const loc = useLocation()
  const [show, setShow] = useState(false)
  const [error, setError] = useState<unknown>(null)

  // Validation messages are translated too: re-built when the language changes so the inline errors
  // follow the switcher.
  const schema = useMemo(() => z.object({
    username: z.string().trim().min(1, i18n.t('auth:usernameRequired')),
    password: z.string().min(1, i18n.t('auth:passwordRequired')),
  }), [i18n, i18n.language])
  type Values = z.infer<typeof schema>

  const { register, handleSubmit, setError: setFieldError, clearErrors, formState: { errors, isSubmitting } } = useForm<Values>({ resolver: zodResolver(schema) })

  if (status === 'authenticated' && user) return <Navigate to={homeFor(user.role)} replace />

  const from = (loc.state as { from?: string } | null)?.from

  const onSubmit = handleSubmit(async (v) => {
    setError(null)
    clearErrors()
    try {
      const u = await signIn(v.username, v.password)
      nav(from && from !== '/login' ? from : homeFor(u.role), { replace: true })
    } catch (e) {
      setError(e)
      if (e instanceof ApiError) {
        for (const [path, message] of Object.entries(e.fieldErrors)) {
          if (path === 'username' || path === 'password') setFieldError(path, { type: 'server', message })
        }
      }
    }
  })

  return (
    <div className="flex min-h-full items-center justify-center bg-gradient-to-br from-brand-900 via-brand-800 to-slate-900 px-4 py-10">
      <div className="w-full max-w-sm">
        <div className="mb-6 flex flex-col items-center text-center text-white">
          <div className="mb-3 flex h-12 w-12 items-center justify-center rounded-2xl bg-white/10 ring-1 ring-white/20"><ShieldCheck className="h-6 w-6" /></div>
          <h1 className="text-2xl font-semibold">{t('title')}</h1>
          <p className="mt-1 text-sm text-brand-100">{t('subtitle')}</p>
        </div>
        <form onSubmit={onSubmit} noValidate className="card space-y-4 p-6">
          {/* Phase 19 FE-19B — the theme is a signed-out choice too: the card is the only surface a
              dark user sees before signing in, so the switch lives here next to the language one. */}
          <div className="flex items-center justify-between gap-2">
            <ThemeSwitcher />
            <LanguageSwitcher variant="select" />
          </div>
          <ApiErrorBanner error={error} onDismiss={() => setError(null)} />
          <Field label={t('username')} error={errors.username?.message}>
            <Input autoComplete="username" autoFocus invalid={!!errors.username} {...register('username')} />
          </Field>
          <Field label={t('password')} error={errors.password?.message}>
            <div className="relative">
              <Input type={show ? 'text' : 'password'} autoComplete="current-password" invalid={!!errors.password} className="pe-10" {...register('password')} />
              <button type="button" onClick={() => setShow((s) => !s)} aria-label={show ? t('hidePassword') : t('showPassword')}
                className="absolute inset-y-0 end-0 flex items-center px-3 text-slate-400 hover:text-slate-600">
                {show ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
              </button>
            </div>
          </Field>
          <Button type="submit" className="w-full" loading={isSubmitting}>{t('signIn')}</Button>
          {demoEnabled && (
            <p className="text-center text-xs text-slate-400">{t('demoHint')} <code className="font-mono">demo</code></p>
          )}
        </form>
      </div>
    </div>
  )
}
