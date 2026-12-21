import { useEffect, useRef, useState } from "react"
import { useMatch } from "react-router"
import { useProjectPermissions } from "@/features/projects/useProjectPermissions"
import { toast } from "sonner"
import { useChat } from "@/hooks/useAi"
import { useActiveSprint, useSprintBoard } from "@/hooks/useSprints"
import { useAuthStore } from "@/store/auth.store"
import { useAiUiStore } from "@/store/ai-ui.store"
import type { ChatMessage } from "@/types/api"
import { loadChat, saveChat } from "../lib/chatStorage"
import { buildStandupPrompt } from "../lib/standup"
import { suggestionsFor } from "../lib/suggestions"
import { AssistantDrawer } from "./AssistantDrawer"
import { GenerateTodosDialog } from "./GenerateTodosDialog"
import { PlanSprintDialog } from "./PlanSprintDialog"
import { SprintSummaryDialog } from "./SprintSummaryDialog"

export function AiHost() {
    const match = useMatch("/projects/:projectId/*")
    const projectId = match?.params.projectId
    const { can } = useProjectPermissions(projectId)
    if (!projectId || !can("aiChat")) return null

    const section = match?.params["*"]?.split("/")[0]

    // key = projectId: switching projects remounts this, so each project loads its own conversation (AI-1).
    return <AiHostView key={projectId} projectId={projectId} section={section} />
}

function AiHostView({ projectId, section }: { projectId: string; section: string | undefined }) {
    const { can } = useProjectPermissions(projectId)
    const drawerOpen = useAiUiStore((s) => s.drawerOpen)
    const generateOpen = useAiUiStore((s) => s.generateOpen)
    const planOpen = useAiUiStore((s) => s.planOpen)
    const summaryOpen = useAiUiStore((s) => s.summaryOpen)
    const closeDrawer = useAiUiStore((s) => s.closeDrawer)
    const closeGenerate = useAiUiStore((s) => s.closeGenerate)
    const closePlan = useAiUiStore((s) => s.closePlan)
    const closeSummary = useAiUiStore((s) => s.closeSummary)
    const closeAll = useAiUiStore((s) => s.closeAll)

    const userId = useAuthStore((state) => state.user?.id)
    const [messages, setMessages] = useState<ChatMessage[]>(() => loadChat(projectId, userId))
    const chat = useChat(projectId)
    const lastStandup = useRef(false)
    const activeSprint = useActiveSprint(projectId)
    // Same cache as the board page: the stand-up is built from the active sprint's columns.
    const board = useSprintBoard(projectId, activeSprint.data?.id)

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

    return (
        <>
        <AssistantDrawer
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
        />
        {generateOpen && can("aiGenerate") && <GenerateTodosDialog projectId={projectId} onClose={closeGenerate} />}
        {planOpen && can("aiPlan") && <PlanSprintDialog projectId={projectId} onClose={closePlan} />}
        {summaryOpen && can("read") && <SprintSummaryDialog projectId={projectId} onClose={closeSummary} />}
        </>
    )
}