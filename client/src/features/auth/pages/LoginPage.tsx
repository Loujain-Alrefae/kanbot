import { Link, useSearchParams } from "react-router"
import { AuthLayout } from "../components/AuthLayout"
import { authLink } from "../lib/destination"
import { LoginForm } from "../components/LoginForm"

export function LoginPage() {
  const [params] = useSearchParams()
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
      <LoginForm />
    </AuthLayout>
  )
}