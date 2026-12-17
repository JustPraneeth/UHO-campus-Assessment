import { createContext, useContext, useEffect, useRef, useState } from "react";
import { useAuth as useClerkAuth, useSignIn, useSignUp } from "@clerk/react";
import api, { getErrorMessage } from "../api/axios";
import { setTokenProvider } from "../api/axios";
import { getSessionCache, removeSessionCache, setSessionCache } from "../utils/sessionCache";

const AuthContext = createContext(null);
const profileCacheKey = (userId) => `uho:profile:${userId}`;

function cachedProfileFor(userId) {
  if (!userId) return null;
  const cached = getSessionCache(profileCacheKey(userId));
  if (
    !cached
    || typeof cached._id !== "string"
    || typeof cached.name !== "string"
    || !["admin", "student"].includes(cached.role)
  ) return null;
  return cached;
}

function cacheProfile(userId, profile) {
  if (!userId || !profile?._id || !profile.name || !["admin", "student"].includes(profile.role)) return;
  setSessionCache(profileCacheKey(userId), {
    _id: profile._id,
    name: profile.name,
    role: profile.role,
  });
}

function incompleteSignUpMessage(signUp) {
  const missingFields = signUp.missingFields || [];
  const unverifiedFields = signUp.unverifiedFields || [];
  if (missingFields.length) {
    const fields = missingFields.map((field) => field.replace(/_/g, " ")).join(", ");
    return `The email code was accepted, but your account still needs: ${fields}. Complete these required fields in your Clerk sign-up settings, then try again.`;
  }
  if (unverifiedFields.length) {
    const fields = unverifiedFields.map((field) => field.replace(/_/g, " ")).join(", ");
    return `The email code was accepted, but these sign-up details still need verification: ${fields}.`;
  }
  return `Email verification did not complete (sign-up status: ${signUp.status || "unknown"}). Check the code and try again.`;
}

function isSignUpEmailVerified(signUp) {
  return signUp.verifications.emailAddress.status === "verified"
    || (
      signUp.status === "missing_requirements"
      && signUp.missingFields.includes("username")
      && !signUp.unverifiedFields.includes("email_address")
    );
}

export function AuthProvider({ children }) {
  const { isLoaded, isSignedIn, userId, getToken, signOut: clerkSignOut } = useClerkAuth();
  const { signIn } = useSignIn();
  const { signUp } = useSignUp();
  const [user, setUser] = useState(null);
  const [loading, setLoading] = useState(true);
  const [profileError, setProfileError] = useState("");
  const pendingProfile = useRef(null);
  const finalizingSignIn = useRef(false);

  useEffect(() => {
    let active = true;
    setTokenProvider(getToken);
    if (!isLoaded) return () => { active = false; };
    if (!isSignedIn) {
      setUser(null);
      setProfileError("");
      setLoading(false);
      return () => { active = false; };
    }
    if (finalizingSignIn.current) return () => { active = false; };
    const cachedProfile = cachedProfileFor(userId);
    if (cachedProfile) {
      setUser(cachedProfile);
      setProfileError("");
      setLoading(false);
    } else {
      setLoading(true);
    }
    fetchProfile()
      .then((data) => {
        if (!active) return;
        setUser(data);
        cacheProfile(userId, data);
        setProfileError("");
      })
      .catch((err) => {
        if (!active) return;
        if (!cachedProfile || [401, 403, 404, 409].includes(err.response?.status)) {
          setUser(null);
          if (userId) removeSessionCache(profileCacheKey(userId));
        }
        setProfileError(getErrorMessage(err));
      })
      .finally(() => { if (active) setLoading(false); });
    return () => { active = false; };
  }, [getToken, isLoaded, isSignedIn, userId]);

  async function fetchProfile(token) {
    const sessionToken = token || await getToken({ skipCache: true });
    if (!sessionToken) {
      throw new Error("Your Clerk session is not available. Please sign in again.");
    }
    const response = await fetch("/api/auth/me", {
      headers: { Authorization: `Bearer ${sessionToken}` },
    });
    const data = await response.json();
    if (!response.ok) {
      const error = new Error(data.message || `Profile request failed (${response.status})`);
      error.response = { status: response.status, data };
      throw error;
    }
    return data;
  }

  async function loadProfile(token) {
    try {
      const data = await fetchProfile(token);
      setUser(data);
      cacheProfile(userId, data);
      setProfileError("");
      return data;
    } catch (err) {
      setUser(null);
      setProfileError(getErrorMessage(err));
      throw err;
    }
  }

  async function finalizeSignIn() {
    finalizingSignIn.current = true;
    try {
      const { error } = await signIn.finalize({
        navigate: ({ session }) => { if (session?.currentTask) return; },
      });
      if (error) throw error;
      const token = await getToken({ skipCache: true });
      if (!token) throw new Error("Unable to establish your session. Please try signing in again.");
      return await loadProfile(token);
    } finally {
      finalizingSignIn.current = false;
    }
  }

  async function login(emailAddress, password) {
    try {
      if (isSignedIn && !user) {
        await clerkSignOut();
      }
      await signIn.reset();
      const attemptSignIn = async () => {
        const result = await signIn.password({ identifier: emailAddress.trim(), password });
        if (result.error) throw result.error;
      };
      try {
        await attemptSignIn();
      } catch (err) {
        if (!/already signed in|already authenticated/i.test(getErrorMessage(err))) throw err;
        await clerkSignOut();
        await signIn.reset();
        await attemptSignIn();
      }
      if (signIn.status === "needs_client_trust" || signIn.status === "needs_second_factor") {
        const emailFactor = signIn.supportedSecondFactors?.find((factor) => factor.strategy === "email_code");
        if (emailFactor) {
          await signIn.mfa.sendEmailCode();
          return { success: true, verificationRequired: true };
        }
        return { success: false, message: "This account requires an additional verification method." };
      }
      if (signIn.status !== "complete") {
        return { success: false, message: "Unable to complete sign-in. Check your account verification settings." };
      }
      const profile = await finalizeSignIn();
      return { success: true, user: profile };
    } catch (err) {
      return { success: false, message: getErrorMessage(err) };
    }
  }

  async function verifySignInCode(code) {
    try {
      const { error } = await signIn.mfa.verifyEmailCode({ code: code.trim() });
      if (error) throw error;
      if (signIn.status !== "complete") return { success: false, message: "Email verification is not complete." };
      const profile = await finalizeSignIn();
      return { success: true, user: profile };
    } catch (err) {
      return { success: false, message: getErrorMessage(err) };
    }
  }

  async function requestPasswordReset(emailAddress) {
    try {
      if (isSignedIn && !user) await clerkSignOut();
      signIn.reset();
      const { error: createError } = await signIn.create({ identifier: emailAddress.trim().toLowerCase() });
      if (createError) throw createError;
      const { error } = await signIn.resetPasswordEmailCode.sendCode();
      if (error) throw error;
      return { success: true };
    } catch (err) {
      return { success: false, message: getErrorMessage(err) };
    }
  }

  async function verifyPasswordResetCode(code) {
    try {
      const { error } = await signIn.resetPasswordEmailCode.verifyCode({ code: code.trim() });
      if (error) throw error;
      return { success: signIn.status === "needs_new_password" };
    } catch (err) {
      return { success: false, message: getErrorMessage(err) };
    }
  }

  async function completePasswordReset(password) {
    try {
      const { error } = await signIn.resetPasswordEmailCode.submitPassword({
        password,
      });
      if (error) throw error;
      if (signIn.status !== "complete") {
        return { success: false, message: "Password reset is not complete. Try verifying the email code again." };
      }
      const profile = await finalizeSignIn();
      return { success: true, user: profile };
    } catch (err) {
      return { success: false, message: getErrorMessage(err) };
    }
  }

  async function register(payload) {
    try {
      pendingProfile.current = {
        name: payload.name,
        collegeName: payload.collegeName,
        university: payload.university,
        degree: payload.degree,
        branch: payload.branch,
        passingYear: Number(payload.passingYear),
        currentYearSemester: payload.currentYearSemester,
        rollNumber: payload.rollNumber,
        city: payload.city,
      };
      const [firstName, ...lastNameParts] = payload.name.trim().split(/\s+/);
      const { error } = await signUp.password({
        emailAddress: payload.email.trim().toLowerCase(),
        password: payload.password,
        username: payload.username.trim(),
        firstName,
        lastName: lastNameParts.join(" "),
      });
      if (error) throw error;
      if (signUp.status === "complete") {
        await signUp.finalize({ navigate: ({ session }) => { if (session?.currentTask) return; } });
        await api.put("/auth/me", pendingProfile.current);
        await loadProfile();
        pendingProfile.current = null;
        return { success: true, authenticated: true };
      }
      await signUp.verifications.sendEmailCode();
      return { success: true, verificationRequired: true };
    } catch (err) {
      pendingProfile.current = null;
      const message = getErrorMessage(err);
      const existingSession = /already signed in|already authenticated/i.test(message);
      return {
        success: false,
        message: existingSession
          ? "This browser already has an active Clerk session. Sign out before creating another account."
          : message,
        existingSession,
        existingAccount: /already exists|already registered/i.test(message),
      };
    }
  }

  async function verifyEmailCode(code, username) {
    try {
      if (signUp.missingFields.includes("username")) {
        if (!username?.trim()) {
          return { success: false, message: "Enter a username to finish creating your account." };
        }
        const { error } = await signUp.update({ username: username.trim() });
        if (error) throw error;
      }
      if (!isSignUpEmailVerified(signUp)) {
        try {
          const { error } = await signUp.verifications.verifyEmailCode({ code: code.trim() });
          if (error) throw error;
        } catch (err) {
          if (!/this verification has already been verified/i.test(getErrorMessage(err))) throw err;
          if (username?.trim() && signUp.status !== "complete") {
            const { error } = await signUp.update({ username: username.trim() });
            if (error) throw error;
          }
        }
      }
      if (signUp.status !== "complete") {
        return { success: false, message: incompleteSignUpMessage(signUp) };
      }
      await signUp.finalize({ navigate: ({ session }) => { if (session?.currentTask) return; } });
      if (pendingProfile.current) await api.put("/auth/me", pendingProfile.current);
      await loadProfile();
      pendingProfile.current = null;
      return { success: true };
    } catch (err) {
      return { success: false, message: getErrorMessage(err) };
    }
  }

  async function resendEmailCode() {
    try {
      const { error } = await signUp.verifications.sendEmailCode();
      if (error) throw error;
      return { success: true };
    } catch (err) {
      return { success: false, message: getErrorMessage(err) };
    }
  }

  async function logout() {
    if (userId) removeSessionCache(profileCacheKey(userId));
    if (user?._id) removeSessionCache(`uho:student-dashboard:${user._id}`);
    await clerkSignOut();
    signIn.reset();
    signUp.reset();
    pendingProfile.current = null;
    setUser(null);
    setProfileError("");
  }

  return (
    <AuthContext.Provider value={{
      user,
      loading,
      sessionActive: isLoaded && Boolean(isSignedIn),
      profileError,
      signupMissingFields: signUp?.missingFields || [],
      signupEmailVerified: signUp ? isSignUpEmailVerified(signUp) : false,
      signupInProgress: Boolean(signUp?.id && signUp.status === "missing_requirements"),
      refreshProfile: loadProfile,
      login,
      verifySignInCode,
      requestPasswordReset,
      verifyPasswordResetCode,
      completePasswordReset,
      register,
      verifyEmailCode,
      resendEmailCode,
      logout,
    }}>
      {children}
    </AuthContext.Provider>
  );
}

export function useAuth() {
  return useContext(AuthContext);
}
