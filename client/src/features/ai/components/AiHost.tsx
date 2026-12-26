import { lazy, Suspense, useEffect, useRef, useState } from "react"
import { useMatch } from "react-router"
import { useProjectPermissions } from "@/features/projects/useProjectPermissions"
import { Spinner } from "@/components/Spinner"
import { toast } from "sonner"
import { useChat } from "@/hooks/useAi"
import { useActiveSprint, useSprintBoard } from "@/hooks/useSprints"
import { useAuthStore } from "@/store/auth.store"
import { useAiUiStore } from "@/store/ai-ui.store"
import type { ChatMessage } from "@/types/api"
import { loadChat, saveChat } from "../lib/chatStorage"
import { buildStandupPrompt } from "../lib/standup"
import { suggestionsFor } from "../lib/suggestions"

const AssistantDrawer = lazy(() => import("./AssistantDrawer").then((module) => ({ default: module.AssistantDrawer })))
const GenerateTodosDialog = lazy(() => import("./GenerateTodosDialog").then((module) => ({ default: module.GenerateTodosDialog })))
const PlanSprintDialog = lazy(() => import("./PlanSprintDialog").then((module) => ({ default: module.PlanSprintDialog })))
const SprintSummaryDialog = lazy(() => import("./SprintSummaryDialog").then((module) => ({ default: module.SprintSummaryDialog })))

export function AiHost() {
    const match = useMatch("/projects/:projectId/*")
    const projectId = match?.params.projectId
    const { can } = useProjectPermissions(projectId)
    const userId = useAuthStore((state) => state.user?.id)
    if (!projectId || !can("aiChat")) return null

    const section = match?.params["*"]?.split("/")[0]

    // A project or account change starts with that conversation's stored history.
    return <AiHostView key={JSON.stringify([projectId, userId])} projectId={projectId} userId={userId} section={section} />
}

function AiHostView({ projectId, userId, section }: { projectId: string; userId?: string; section?: string }) {
    const { can } = useProjectPermissions(projectId)
    const drawerOpen = useAiUiStore((s) => s.drawerOpen)
    const [drawerOpened, setDrawerOpened] = useState(false)
    // Keep the controlled sheet mounted for close transitions and focus restoration.
    if (drawerOpen && !drawerOpened) setDrawerOpened(true)
    const generateOpen = useAiUiStore((s) => s.generateOpen)
    const planOpen = useAiUiStore((s) => s.planOpen)
    const summaryOpen = useAiUiStore((s) => s.summaryOpen)
    const closeDrawer = useAiUiStore((s) => s.closeDrawer)
    const closeGenerate = useAiUiStore((s) => s.closeGenerate)
    const closePlan = useAiUiStore((s) => s.closePlan)
    const closeSummary = useAiUiStore((s) => s.closeSummary)
    const closeAll = useAiUiStore((s) => s.closeAll)

    const [messages, setMessages] = useState<ChatMessage[]>(() => loadChat(projectId, userId))
    const chat = useChat(projectId)
    const lastStandup = useRef(false)
    const sprintSection = section === "board" || section === "sprints"
    const activeSprint = useActiveSprint(drawerOpen && sprintSection ? projectId : undefined)
    // Same cache as the board page: the stand-up is built from the active sprint's columns.
    const board = useSprintBoard(projectId, drawerOpen && sprintSection && can("aiStandup") ? activeSprint.data?.id : undefined)

    useEffect(() => closeAll, [closeAll])

    useEffect(() => {
        saveChat(projectId, userId, messages)
    }, [projectId, userId, messages])

    function request(history: ChatMessage[], standup: boolean) {
        chat.mutate({ messages: history, standup }, {
        onSuccess: (response) => setMessages((current) => [...current, response.message]),
        })
    }

    function handleSend(text: string, standup = false) {
        lastStandup.current = standup
        const history: ChatMessage[] = [...messages, { role: "user", content: text }]
        setMessages(history)
        request(history, standup)
    }

    function handleRetry() {
        request(messages, lastStandup.current)
    }

    function handleNewChat() {
        chat.reset()
        setMessages([])
    }

    // X6: the request is built from live data and sent like any other message.
    function handleStandup() {
        if (!can("aiStandup") || !activeSprint.data || !board.data || chat.isPending) return
        handleSend(buildStandupPrompt(activeSprint.data, board.data.columns), true)
    }

    // E3: other screens ask the assistant through the store ("Improve with AI").
    function handleExternalPrompt(text: string) {
        if (chat.isPending) {
        toast.info("The assistant is still answering. Try again in a moment.")
        return
        }
        handleSend(text)
    }
    const externalPromptRef = useRef(handleExternalPrompt)
    useEffect(() => {
        externalPromptRef.current = handleExternalPrompt
    })
    useEffect(
        () =>
        useAiUiStore.subscribe((state) => {
            const prompt = state.pendingPrompt
            if (!prompt) return
            useAiUiStore.getState().consumePrompt()
            externalPromptRef.current(prompt)
        }),
        [],
    )

    const loading = <div className="pointer-events-none fixed end-4 top-4 z-50"><Spinner /></div>

    return (
        <>
            <Suspense fallback={loading}>
                {drawerOpened && <AssistantDrawer
                    open={drawerOpen}
                    onClose={closeDrawer}
                    messages={messages}
                    pending={chat.isPending}
                    error={chat.error}
                    hasActiveSprint={Boolean(activeSprint.data)}
                    standupReady={board.isSuccess}
                    suggestions={suggestionsFor(section)}
                    section={section}
                    onSend={handleSend}
                    onStandup={handleStandup}
                    onRetry={handleRetry}
                    onNewChat={handleNewChat}
                />}
            </Suspense>
            <Suspense fallback={loading}>
                {generateOpen && can("aiGenerate") && <GenerateTodosDialog projectId={projectId} onClose={closeGenerate} />}
                {planOpen && can("aiPlan") && <PlanSprintDialog projectId={projectId} onClose={closePlan} />}
                {summaryOpen && can("read") && <SprintSummaryDialog projectId={projectId} onClose={closeSummary} />}
            </Suspense>
        </>
    )
}