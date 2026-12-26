import { createBrowserRouter, Navigate } from "react-router"
import { GuestRoute, ProtectedRoute, RootRedirect } from "@/features/auth/components/RouteGuards"
import { Spinner } from "@/components/Spinner"
import { RouteErrorPage } from "@/components/RouteErrorPage"
import { captureInvitationLink, clearInvitation, invitationRoute, receivedRoute } from "@/features/invitations/link"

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
    hydrateFallbackElement: <div className="grid min-h-dvh place-items-center"><Spinner /></div>,
    children: [
      {
        element: <GuestRoute />,
        children: [
          {
            path: "/login",
            lazy: async () => ({ Component: (await import("@/features/auth/pages/LoginPage")).LoginPage }),
          },
          {
            path: "/register",
            lazy: async () => ({ Component: (await import("@/features/auth/pages/RegisterPage")).RegisterPage }),
          },
          { path: "/register/verify", element: <Navigate to="/register" replace /> },
          { path: "/register/complete", element: <Navigate to="/register" replace /> },
        ],
      },
      {
        element: <ProtectedRoute />,
        children: [
          {
            lazy: async () => ({ Component: (await import("@/components/layout/AppShell")).AppShell }),
            children: [
              {
                path: "/profile",
                lazy: async () => ({ Component: (await import("@/features/profile/ProfilePage")).ProfilePage }),
              },
              {
                path: "/projects",
                lazy: async () => ({ Component: (await import("@/features/projects/pages/ProjectsPage")).ProjectsPage }),
              },
              {
                path: receivedRoute,
                lazy: async () => ({ Component: (await import("@/features/invitations/ReceivedInvitationsPage")).ReceivedInvitationsPage }),
              },
              {
                path: "/projects/:projectId",
                lazy: async () => ({ Component: (await import("@/features/projects/components/ProjectRoute")).ProjectRoute }),
                children: [
                  { index: true, element: <Navigate to="backlog" replace /> },
                  {
                    path: "backlog",
                    lazy: async () => ({ Component: (await import("@/features/backlog/pages/BacklogPage")).BacklogPage }),
                  },
                  {
                    path: "board",
                    lazy: async () => ({ Component: (await import("@/features/board/pages/BoardPage")).BoardPage }),
                  },
                  {
                    path: "members",
                    lazy: async () => ({ Component: (await import("@/features/team/MembersPage")).MembersPage }),
                  },
                  {
                    path: "sprints/:sprintId?",
                    lazy: async () => ({ Component: (await import("@/features/sprints/pages/SprintsPage")).SprintsPage }),
                  },
                ],
              },
            ],
          },
        ],
      },
      {
        path: invitationRoute,
        lazy: async () => ({ Component: (await import("@/features/invitations/InvitationLinkPage")).InvitationLinkPage }),
      },
      {
        path: "/verify-email",
        lazy: async () => ({ Component: (await import("@/features/auth/pages/EmailVerificationPage")).EmailVerificationPage }),
      },
      { path: "/", element: <RootRedirect /> },      {
        path: "*",
        lazy: async () => ({ Component: (await import("@/features/errors/pages/NotFoundPage")).NotFoundPage }),
      },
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
