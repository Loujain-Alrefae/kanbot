import { createBrowserRouter, Navigate } from "react-router"
import { GuestRoute, ProtectedRoute } from "@/features/auth/components/RouteGuards"
import { LoginPage } from "@/features/auth/pages/LoginPage"
import { EmailVerificationPage } from '@/features/auth/pages/EmailVerificationPage'
import { RegisterPage } from "@/features/auth/pages/RegisterPage"
import { AppShell } from "@/components/layout/AppShell"
import { RouteErrorPage } from "@/components/RouteErrorPage"
import { ProfilePage } from "@/features/profile/ProfilePage"
import { MembersPage } from "@/features/team/MembersPage"
import { ProjectsPage } from "@/features/projects/pages/ProjectsPage"
import { BacklogPage } from "@/features/backlog/pages/BacklogPage"
import { BoardPage } from "@/features/board/pages/BoardPage"
import { SprintsPage } from "@/features/sprints/pages/SprintsPage"
import { ProjectRoute } from "@/features/projects/components/ProjectRoute"
import { InvitationLinkPage } from "@/features/invitations/InvitationLinkPage"
import { ReceivedInvitationsPage } from "@/features/invitations/ReceivedInvitationsPage"
import { captureInvitationLink, clearInvitation, invitationRoute, receivedRoute } from "@/features/invitations/link"
import { NotFoundPage } from "@/features/errors/pages/NotFoundPage"


captureInvitationLink(window.location, window.history)
window.addEventListener("hashchange", () => captureInvitationLink(window.location, window.history))
window.addEventListener("storage", (event) => {
  if (event.storageArea === localStorage && (event.key === "kanbot-auth" || event.key === null)) clearInvitation()
})

// Remove fragments from obsolete verification links before router initialization.
const verificationPath = window.location.pathname.replace(/\/$/, "").toLowerCase()
if (["/register/verify", "/verify-email"].includes(verificationPath) && window.location.hash) {
  window.history.replaceState(window.history.state, "", window.location.pathname + window.location.search)
}

export const router = createBrowserRouter([
  {
    // Pathless root: any error thrown while rendering a page below ends here instead of React Router's default screen.
    errorElement: <RouteErrorPage />,
    children: [
      {
        element: <GuestRoute />,
        children: [
          { path: "/login", element: <LoginPage /> },
          { path: "/register", element: <RegisterPage /> },
          { path: "/register/verify", element: <Navigate to="/register" replace /> },
          { path: "/register/complete", element: <Navigate to="/register" replace /> },
        ],
      },
      {
        element: <ProtectedRoute />,
        children: [
          {
            element: <AppShell />,
            children: [
              { path: "/profile", element: <ProfilePage /> },
              { path: "/projects", element: <ProjectsPage /> },
              { path: receivedRoute, element: <ReceivedInvitationsPage /> },
              {
                path: "/projects/:projectId",
                element: <ProjectRoute />,
                children: [
                  { index: true, element: <Navigate to="backlog" replace /> },
                  { path: "backlog", element: <BacklogPage /> },
                  { path: "board", element: <BoardPage /> },
                  { path: "members", element: <MembersPage /> },
                  { path: "sprints/:sprintId?", element: <SprintsPage /> },
                ],
              },
            ],
          },
        ],
      },
      { path: invitationRoute, element: <InvitationLinkPage /> },
      { path: "/verify-email", element: <EmailVerificationPage /> },
      { path: "/", element: <Navigate to="/projects" replace /> },
      { path: "*", element: <NotFoundPage /> },
    ],
  },
])

router.subscribe(({ location }) => {
  const path = location.pathname.toLowerCase().replace(/\/$/, "")
  if (path === invitationRoute) return
  const continuation = new URLSearchParams(location.search).get("redirect")
  if (["/login", "/register", "/verify-email"].includes(path) && continuation === invitationRoute) return
  clearInvitation()
})
