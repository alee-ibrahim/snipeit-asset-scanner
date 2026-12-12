import { useCallback, useEffect, useState } from 'react'
import { toast } from 'sonner'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardDescription, CardFooter, CardHeader, CardTitle } from '@/components/ui/card'
import { Input } from '@/components/ui/input'
import { InputOTP, InputOTPGroup, InputOTPSlot } from '@/components/ui/input-otp'
import { Label } from '@/components/ui/label'
import { Spinner } from '@/components/ui/spinner'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { useConfirm } from '@/hooks/use-confirm'
import { adminApi, ApiError, downloadBlob, type AuditRecord, type ManualAsset } from '@/lib/api'
import { getStoredToken } from '@/lib/helpers'
import { AuditsTab } from './tabs/audits-tab'
import { NoQrTab } from './tabs/noqr-tab'
import { UnauditedTab } from './tabs/unaudited-tab'

type AuthState = 'checking' | 'login' | 'ready'
interface Challenge { id: string; sentTo: string[]; length: number }

function LoginCard({ onDone }: { onDone: () => void }) {
  const [pwInput, setPwInput] = useState('')
  const [code, setCode] = useState('')
  const [challenge, setChallenge] = useState<Challenge | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)

  const submitPassword = async () => {
    setBusy(true)
    setError(null)
    try {
      const r = await adminApi.login(pwInput)
      if (r.otp_required) {
        setChallenge({ id: r.challenge, sentTo: r.sent_to, length: r.otp_length })
        setCode('')
      } else {
        onDone()
      }
    } catch (e) {
      setError(e instanceof ApiError && e.status === 401 ? 'Wrong password. Try again.' : (e as Error).message)
    } finally {
      setBusy(false)
    }
  }

  const submitCode = async (value = code) => {
    if (!challenge || value.length !== challenge.length) return
    setBusy(true)
    setError(null)
    try {
      await adminApi.verifyOtp(challenge.id, value)
      onDone()
    } catch (e) {
      if (e instanceof ApiError && e.status === 410) {
        setChallenge(null)
        setPwInput('')
        setError(e.message)
      } else {
        setError(e instanceof ApiError && e.status === 401 ? 'Wrong code. Try again.' : (e as Error).message)
        setCode('')
      }
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="flex min-h-dvh items-center justify-center p-3 sm:p-4">
      <Card className="w-full max-w-sm">
        <CardHeader>
          <CardTitle>Admin dashboard</CardTitle>
          <CardDescription>
            {challenge
              ? `Enter the ${challenge.length}-digit code sent to ${challenge.sentTo.join(', ')}.`
              : 'Enter the admin password to continue.'}
          </CardDescription>
        </CardHeader>
        <CardContent>
          {challenge ? (
            <form id="login-form" className="grid justify-items-center gap-2" onSubmit={(e) => { e.preventDefault(); void submitCode() }}>
              <Label htmlFor="admin-code" className="sr-only">Login code</Label>
              <InputOTP id="admin-code" maxLength={challenge.length} value={code} autoFocus disabled={busy}
                inputMode="numeric" autoComplete="one-time-code" pattern="^[0-9]+$" className="text-base"
                onChange={setCode} onComplete={(v: string) => void submitCode(v)}>
                <InputOTPGroup>
                  {Array.from({ length: challenge.length }, (_, i) => (
                    <InputOTPSlot key={i} index={i} className="size-11 text-base" aria-invalid={!!error || undefined} />
                  ))}
                </InputOTPGroup>
              </InputOTP>
              {error && <p className="text-sm text-destructive" role="alert">{error}</p>}
            </form>
          ) : (
            <form id="login-form" className="grid gap-2" onSubmit={(e) => { e.preventDefault(); void submitPassword() }}>
              <Label htmlFor="admin-password">Password</Label>
              <Input id="admin-password" type="password" autoComplete="current-password" value={pwInput} autoFocus
                className="h-11 text-base" onChange={(e) => setPwInput(e.target.value)} aria-invalid={!!error || undefined} />
              {error && <p className="text-sm text-destructive" role="alert">{error}</p>}
            </form>
          )}
        </CardContent>
        <CardFooter className="flex-col gap-2">
          <Button type="submit" form="login-form" size="lg" className="h-11 w-full"
            disabled={busy || (challenge ? code.length !== challenge.length : !pwInput)}>
            {busy && <Spinner />} {challenge ? 'Verify' : 'Continue'}
          </Button>
          {challenge ? (
            <Button variant="outline" size="lg" className="h-11 w-full" disabled={busy}
              onClick={() => { setChallenge(null); setError(null); setPwInput('') }}>Start over</Button>
          ) : (
            <Button asChild variant="outline" size="lg" className="h-11 w-full"><a href="/">Back to scanner</a></Button>
          )}
        </CardFooter>
      </Card>
    </div>
  )
}

export default function AdminApp() {
  const [auth, setAuth] = useState<AuthState>('checking')
  const [audits, setAudits] = useState<AuditRecord[]>([])
  const [manual, setManual] = useState<ManualAsset[]>([])
  const [resolveToken, setResolveToken] = useState(() => getStoredToken('audit_snipeit_token') || '')
  const { confirm, dialog } = useConfirm()

  useEffect(() => {
    sessionStorage.removeItem('admin_password') // left behind by older versions
    adminApi.session()
      .then((s) => setAuth(s.authenticated ? 'ready' : 'login'))
      .catch(() => setAuth('login'))
  }, [])

  const expired = useCallback(() => {
    toast('Session expired. Log in again.')
    setAuth('login')
  }, [])

  const logout = async () => {
    await adminApi.logout().catch(() => {})
    setAudits([])
    setManual([])
    setAuth('login')
  }

  const loadAudits = useCallback(async () => {
    try {
      setAudits(await adminApi.audits())
    } catch (e) {
      if (e instanceof ApiError && e.status === 401) expired()
      else toast.error('Could not load audits')
    }
  }, [expired])

  const loadManual = useCallback(async () => {
    try {
      setManual(await adminApi.manualAssets())
    } catch (e) {
      if (e instanceof ApiError && e.status === 401) expired()
      else toast.error('Could not load no-QR records')
    }
  }, [expired])

  useEffect(() => {
    if (auth !== 'ready') return
    void loadAudits()
    void loadManual()
  }, [auth, loadAudits, loadManual])

  const exportExcel = async () => {
    try {
      downloadBlob(await adminApi.exportAll(), 'audit_report.xlsx')
    } catch (e) {
      if (e instanceof ApiError && e.status === 401) expired()
      else toast.error('Failed to export')
    }
  }

  if (auth === 'checking') {
    return <div className="flex min-h-dvh items-center justify-center"><Spinner /></div>
  }

  if (auth === 'login') return <LoginCard onDone={() => setAuth('ready')} />

  return (
    <div className="min-h-dvh">
      <header className="sticky top-0 z-40 border-b bg-background">
        <div className="mx-auto flex max-w-7xl items-center gap-2 px-4 py-2">
          <span className="mr-auto truncate font-semibold">Audit Dashboard</span>
          <Button asChild variant="ghost"><a href="/">Scanner</a></Button>
          <Button variant="outline" onClick={() => void exportExcel()}>Export Excel</Button>
          <Button variant="ghost" onClick={() => void logout()}>Log out</Button>
        </div>
      </header>

      <main className="mx-auto max-w-7xl p-4">
        <Tabs defaultValue="audits">
          <TabsList>
            <TabsTrigger value="audits">Audits ({audits.length})</TabsTrigger>
            <TabsTrigger value="noqr">No-QR ({manual.length})</TabsTrigger>
            <TabsTrigger value="unaudited">Unaudited</TabsTrigger>
          </TabsList>
          <TabsContent value="audits">
            <AuditsTab audits={audits} reload={loadAudits} resolveToken={resolveToken} setResolveToken={setResolveToken} confirm={confirm} />
          </TabsContent>
          <TabsContent value="noqr">
            <NoQrTab records={manual} reload={loadManual} confirm={confirm} />
          </TabsContent>
          <TabsContent value="unaudited">
            <UnauditedTab />
          </TabsContent>
        </Tabs>
      </main>
      {dialog}
    </div>
  )
}
