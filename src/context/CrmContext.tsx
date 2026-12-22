import React, { createContext, useContext, useEffect, useState, useCallback } from "react";
import {
  Lead,
  Audience,
  Script,
  LossReason,
  AppSettings,
  DashboardMetrics,
  UserSession,
} from "../types";
import { api } from "../services/api";
import {
  auth,
  googleProvider,
  signInWithPopup,
  signInWithRedirect,
  getRedirectResult,
  firebaseSignOut,
  onAuthStateChanged,
  FirebaseUser,
} from "../lib/firebase";

export type NavTab =
  | "dashboard"
  | "leads"
  | "pipeline"
  | "agenda"
  | "inbox"
  | "apify_import"
  | "paid_traffic"
  | "audiences"
  | "scripts"
  | "intelligence"
  | "settings";

export interface ToastMessage {
  id: string;
  type: "success" | "error" | "info" | "warning";
  title: string;
  message?: string;
  duration?: number;
}

export type LeadViewMode = "table" | "prospect";

export interface LeadFilterParams {
  importBatchId?: string;
  audienceId?: string;
  search?: string;
  status?: string;
}

interface CrmContextType {
  activeTab: NavTab;
  setActiveTab: (tab: NavTab) => void;
  leadViewMode: LeadViewMode;
  setLeadViewMode: (mode: LeadViewMode) => void;
  leadFilterParams: LeadFilterParams | null;
  setLeadFilterParams: React.Dispatch<React.SetStateAction<LeadFilterParams | null>>;
  navigateToLeads: (params?: LeadFilterParams) => void;
  startProspecting: () => void;
  leads: Lead[];
  setLeads: React.Dispatch<React.SetStateAction<Lead[]>>;
  audiences: Audience[];
  setAudiences: React.Dispatch<React.SetStateAction<Audience[]>>;
  scripts: Script[];
  setScripts: React.Dispatch<React.SetStateAction<Script[]>>;
  lossReasons: LossReason[];
  setLossReasons: React.Dispatch<React.SetStateAction<LossReason[]>>;
  settings: AppSettings | null;
  setSettings: React.Dispatch<React.SetStateAction<AppSettings | null>>;
  session: UserSession | null;
  metrics: DashboardMetrics | null;
  loading: boolean;
  loginError: string | null;
  selectedLeadId: string | null;
  setSelectedLeadId: (id: string | null) => void;
  isNewLeadModalOpen: boolean;
  setIsNewLeadModalOpen: (open: boolean) => void;
  isDetailDrawerOpen: boolean;
  setIsDetailDrawerOpen: (open: boolean) => void;
  toasts: ToastMessage[];
  addToast: (toast: Omit<ToastMessage, "id">) => void;
  removeToast: (id: string) => void;
  refreshAll: () => Promise<void>;
  refreshLeads: () => Promise<void>;
  refreshMetrics: (params?: { periodType?: string; sourceFilter?: string }) => Promise<void>;
  openLeadDetails: (leadId: string) => void;
  loginWithGoogle: () => Promise<void>;
  logoutWithGoogle: () => Promise<void>;
  firebaseUser: FirebaseUser | null;
  isFirebaseConnected: boolean;
  upsertLeadInState: (lead: Lead) => void;
  removeLeadFromState: (id: string) => void;
  upsertAudienceInState: (audience: Audience) => void;
  removeAudienceFromState: (id: string) => void;
  upsertScriptInState: (script: Script) => void;
  removeScriptFromState: (id: string) => void;
}

const CrmContext = createContext<CrmContextType | undefined>(undefined);

function getLoginErrorMessage(error: unknown): string {
  const authError = error as { code?: string; message?: string };
  const code = authError?.code || "";
  const message = authError?.message || "";

  if (code === "auth/unauthorized-domain") {
    return `O domínio ${window.location.hostname} ainda não foi autorizado no Firebase Authentication. Adicione esse domínio em Authentication → Settings → Authorized domains.`;
  }
  if (code === "auth/operation-not-allowed") {
    return "O login com Google está desativado no Firebase Authentication. Ative Google em Authentication → Sign-in method.";
  }
  if (code === "auth/popup-closed-by-user") {
    return "A janela de login foi fechada antes de concluir. Tente novamente e mantenha a janela aberta.";
  }
  if (code === "auth/network-request-failed") {
    return "Não foi possível conectar ao Google. Confira sua conexão e tente novamente.";
  }
  if (code === "auth/invalid-api-key") {
    return "A chave do Firebase configurada para este preview não é válida.";
  }
  if (/unexpected token|not valid json|invalid json/i.test(message)) {
    return "O Google conectou, mas o servidor do CRM não respondeu corretamente. Tente novamente quando a API estiver disponível.";
  }
  if (/failed to fetch|networkerror|load failed/i.test(message)) {
    return "O Google pode ter autenticado, mas a API do CRM não respondeu. Confira a conexão do servidor e tente novamente.";
  }
  return message || "Não foi possível concluir o login. Tente novamente.";
}

export const CrmProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const [activeTab, setActiveTab] = useState<NavTab>("dashboard");
  const [leadViewMode, setLeadViewMode] = useState<LeadViewMode>("table");
  const [leadFilterParams, setLeadFilterParams] = useState<LeadFilterParams | null>(null);
  const [leads, setLeads] = useState<Lead[]>([]);
  const [audiences, setAudiences] = useState<Audience[]>([]);
  const [scripts, setScripts] = useState<Script[]>([]);
  const [lossReasons, setLossReasons] = useState<LossReason[]>([]);
  const [settings, setSettings] = useState<AppSettings | null>(null);
  const [session, setSession] = useState<UserSession | null>(null);
  const [metrics, setMetrics] = useState<DashboardMetrics | null>(null);
  const [loading, setLoading] = useState(true);
  const [loginError, setLoginError] = useState<string | null>(null);
  const [firebaseUser, setFirebaseUser] = useState<FirebaseUser | null>(null);
  const [isFirebaseConnected, setIsFirebaseConnected] = useState<boolean>(true);

  const [selectedLeadId, setSelectedLeadId] = useState<string | null>(null);
  const [isNewLeadModalOpen, setIsNewLeadModalOpen] = useState(false);
  const [isDetailDrawerOpen, setIsDetailDrawerOpen] = useState(false);

  const [toasts, setToasts] = useState<ToastMessage[]>([]);

  const addToast = useCallback((toast: Omit<ToastMessage, "id">) => {
    const id = `toast_${Date.now()}_${Math.random().toString(36).substring(2, 5)}`;
    setToasts((prev) => [...prev, { ...toast, id }]);
    const dur = toast.duration || 4000;
    setTimeout(() => {
      setToasts((prev) => prev.filter((t) => t.id !== id));
    }, dur);
  }, []);

  const removeToast = useCallback((id: string) => {
    setToasts((prev) => prev.filter((t) => t.id !== id));
  }, []);

  const upsertLeadInState = useCallback((lead: Lead) => {
    setLeads((prev) => {
      const idx = prev.findIndex((l) => l.id === lead.id);
      if (idx >= 0) {
        const next = [...prev];
        next[idx] = lead;
        return next;
      }
      return [lead, ...prev];
    });
  }, []);

  const removeLeadFromState = useCallback((id: string) => {
    setLeads((prev) => prev.filter((l) => l.id !== id));
  }, []);

  const upsertAudienceInState = useCallback((audience: Audience) => {
    setAudiences((prev) => {
      const idx = prev.findIndex((a) => a.id === audience.id);
      if (idx >= 0) {
        const next = [...prev];
        next[idx] = audience;
        return next;
      }
      return [...prev, audience];
    });
  }, []);

  const removeAudienceFromState = useCallback((id: string) => {
    setAudiences((prev) => prev.filter((a) => a.id !== id));
  }, []);

  const upsertScriptInState = useCallback((script: Script) => {
    setScripts((prev) => {
      const idx = prev.findIndex((s) => s.id === script.id);
      if (idx >= 0) {
        const next = [...prev];
        next[idx] = script;
        return next;
      }
      return [...prev, script];
    });
  }, []);

  const removeScriptFromState = useCallback((id: string) => {
    setScripts((prev) => prev.filter((s) => s.id !== id));
  }, []);

  const refreshLeads = useCallback(async () => {
    if (!auth.currentUser) return;
    try {
      const data = await api.getLeads({ isArchived: false });
      setLeads(data);
    } catch (err: any) {
      console.error("Error loading leads:", err);
    }
  }, []);

  const refreshMetrics = useCallback(
    async (params: { periodType?: string; sourceFilter?: string } = {}) => {
      if (!auth.currentUser) return;
      try {
        const data = await api.getDashboardMetrics(params);
        setMetrics(data);
      } catch (err: any) {
        console.error("Error loading metrics:", err);
      }
    },
    []
  );

  const refreshAll = useCallback(async () => {
    if (!auth.currentUser) {
      setLoading(false);
      return;
    }
    setLoading(true);
    try {
      const sessData = await api.getSession();
      setLoginError(null);
      setSession(sessData);

      if (!sessData.isAuthorized) {
        setLoading(false);
        return;
      }

      const [leadsData, audData, scrData, lossData, settData, metData] =
        await Promise.all([
          api.getLeads({ isArchived: false }),
          api.getAudiences(true),
          api.getScripts(true),
          api.getLossReasons(true),
          api.getSettings(),
          api.getDashboardMetrics({ periodType: "thisMonth", sourceFilter: "all" }),
        ]);

      setLeads(leadsData);
      setAudiences(audData);
      setScripts(scrData);
      setLossReasons(lossData);
      setSettings(settData);
      setMetrics(metData);
    } catch (err: any) {
      setLoginError(getLoginErrorMessage(err));
      console.error("Error loading initial CRM data:", err);
      if (err.status === 403) {
        addToast({
          type: "error",
          title: "Acesso Não Autorizado",
          message: err.message || "Seu e-mail não possui permissão para acessar este CRM.",
        });
      } else if (err.status !== 401) {
        addToast({
          type: "error",
          title: "Erro de conexão",
          message: "Não foi possível carregar os dados do servidor. Verifique a conexão.",
        });
      }
    } finally {
      setLoading(false);
    }
  }, [addToast]);

  const openLeadDetails = useCallback((leadId: string) => {
    setSelectedLeadId(leadId);
    setIsDetailDrawerOpen(true);
  }, []);

  const loginWithGoogle = useCallback(async () => {
    setLoginError(null);
    try {
      setLoading(true);
      let user: FirebaseUser;
      try {
        const result = await signInWithPopup(auth, googleProvider);
        user = result.user;
      } catch (error: any) {
        if (error?.code === "auth/popup-blocked" || error?.code === "auth/operation-not-supported-in-this-environment") {
          await signInWithRedirect(auth, googleProvider);
          return;
        }
        throw error;
      }

      if (!user.email) {
        throw new Error("A conta Google selecionada não retornou um endereço de e-mail.");
      }
      setFirebaseUser(user);

      const sessData = await api.getSession();
      setSession(sessData);
      if (sessData.isAuthorized) {
        setLoginError(null);
        addToast({
          type: "success",
          title: "Login realizado com sucesso",
          message: `Bem-vindo ao CRM de Prospecção, ${user.displayName || user.email}!`,
        });
        await refreshAll();
      } else {
        const message = `O e-mail ${user.email} não possui autorização neste CRM.`;
        setLoginError(message);
        addToast({
          type: "warning",
          title: "Acesso Negado",
          message,
        });
      }
    } catch (error: any) {
      const message = getLoginErrorMessage(error);
      console.error("Google Auth error:", error);
      setLoginError(message);
      addToast({
        type: "error",
        title: "Falha no login",
        message,
      });
    } finally {
      setLoading(false);
    }
  }, [addToast, refreshAll]);

  const logoutWithGoogle = useCallback(async () => {
    try {
      await firebaseSignOut(auth);
      setFirebaseUser(null);
      setLoginError(null);
      setSession(null);
      setLeads([]);
      setAudiences([]);
      setScripts([]);
      setLossReasons([]);
      setSettings(null);
      setMetrics(null);
      addToast({
        type: "info",
        title: "Desconectado",
        message: "Sessão encerrada com sucesso.",
      });
    } catch (err: any) {
      console.error("Error signing out:", err);
    }
  }, [addToast]);

  // Listen to Firebase Auth state changes and complete redirect-based sign-ins.
  useEffect(() => {
    const unsubscribe = onAuthStateChanged(auth, async (user) => {
      setFirebaseUser(user);
      if (user) {
        setLoading(true);
        try {
          const sessData = await api.getSession();
          setSession(sessData);
          if (sessData.isAuthorized) {
            setLoginError(null);
            await refreshAll();
          } else {
            setLoginError(`O e-mail ${user.email || "da conta Google"} não possui autorização neste CRM.`);
            setLoading(false);
          }
        } catch (error) {
          setLoginError(getLoginErrorMessage(error));
          setLoading(false);
        }
      } else {
        setSession(null);
        setLeads([]);
        setLoginError(null);
        setLoading(false);
      }
    });

    void getRedirectResult(auth).catch((error) => {
      setLoginError(getLoginErrorMessage(error));
    });

    api.getHealth()
      .then((health) => {
        setIsFirebaseConnected(Boolean(health?.database?.reachable && health?.database?.status === "ok"));
      })
      .catch(() => {
        setIsFirebaseConnected(false);
      });

    return () => unsubscribe();
  }, [refreshAll]);

  const startProspecting = useCallback(() => {
    setActiveTab("leads");
    setLeadViewMode("prospect");
  }, []);

  const navigateToLeads = useCallback((params?: LeadFilterParams) => {
    if (params) {
      setLeadFilterParams(params);
    }
    setLeadViewMode("table");
    setActiveTab("leads");
  }, []);

  return (
    <CrmContext.Provider
      value={{
        activeTab,
        setActiveTab,
        leadViewMode,
        setLeadViewMode,
        leadFilterParams,
        setLeadFilterParams,
        navigateToLeads,
        startProspecting,
        leads,
        setLeads,
        audiences,
        setAudiences,
        scripts,
        setScripts,
        lossReasons,
        setLossReasons,
        settings,
        setSettings,
        session,
        metrics,
        loading,
        loginError,
        selectedLeadId,
        setSelectedLeadId,
        isNewLeadModalOpen,
        setIsNewLeadModalOpen,
        isDetailDrawerOpen,
        setIsDetailDrawerOpen,
        toasts,
        addToast,
        removeToast,
        refreshAll,
        refreshLeads,
        refreshMetrics,
        openLeadDetails,
        loginWithGoogle,
        logoutWithGoogle,
        firebaseUser,
        isFirebaseConnected,
        upsertLeadInState,
        removeLeadFromState,
        upsertAudienceInState,
        removeAudienceFromState,
        upsertScriptInState,
        removeScriptFromState,
      }}
    >
      {children}
    </CrmContext.Provider>
  );
};

export function useCrm() {
  const context = useContext(CrmContext);
  if (!context) {
    throw new Error("useCrm must be used within a CrmProvider");
  }
  return context;
}
