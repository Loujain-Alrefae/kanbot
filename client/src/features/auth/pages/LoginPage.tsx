import { Link, useLocation, useSearchParams } from "react-router"
import { AuthLayout } from "../components/AuthLayout"
import { authLink } from "../lib/destination"
import { AuthFeedback } from "../components/AuthFeedback"
import { LoginForm } from "../components/LoginForm"

export function LoginPage() {
  const [params] = useSearchParams()
  const passwordChanged = useLocation().state?.passwordChanged === true
  return (
    <AuthLayout
      title="Welcome back"
      subtitle="Log in to pick up your sprint."
      footer={
        <>
          No account?{" "}
          <Link to={authLink("/register", params.get("redirect"))} className="font-medium text-foreground underline underline-offset-4">
            Create one
          </Link>
        </>
      }
    >
      {passwordChanged && <div className="mb-4"><AuthFeedback status="Password changed. Log in again with your new password." /></div>}
      <LoginForm />
    </AuthLayout>
  )
}