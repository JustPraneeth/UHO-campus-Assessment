import { useEffect, useRef, useState } from "react";
import { Navigate } from "react-router-dom";
import { useAuth } from "../context/AuthContext";

export default function PrivateRoute({ children, role }) {
  const { user, loading, refreshProfile } = useAuth();
  const refreshedFor = useRef("");
  const [checkingRole, setCheckingRole] = useState(false);
  const [roleRefreshError, setRoleRefreshError] = useState("");
  const roleMismatch = Boolean(user && role && user.role !== role);
  const refreshKey = roleMismatch ? `${user._id}:${role}` : "";

  useEffect(() => {
    if (!roleMismatch || refreshedFor.current === refreshKey) return;
    refreshedFor.current = refreshKey;
    setCheckingRole(true);
    setRoleRefreshError("");
    refreshProfile()
      .catch((error) => setRoleRefreshError(error.message || "Unable to refresh your account role."))
      .finally(() => setCheckingRole(false));
  }, [refreshKey, refreshProfile, roleMismatch]);

  if (loading || checkingRole || (roleMismatch && refreshedFor.current !== refreshKey)) {
    return <div className="page-loading">Loading…</div>;
  }
  if (roleRefreshError) return <div className="alert alert-error" role="alert">{roleRefreshError}</div>;
  if (!user) return <Navigate to="/login" replace />;
  if (role && user.role !== role) return <Navigate to="/" replace />;

  return children;
}
