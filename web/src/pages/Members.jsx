import { useCallback, useEffect, useState } from "react";
import { api } from "../api";
import MemberTable from "../components/MemberTable";
import { ErrorBanner, PageHeader, errorText } from "../components/ui";

export default function Members() {
  const [members, setMembers] = useState(null);
  const [error, setError] = useState(null);
  const [notice, setNotice] = useState(null);

  const load = useCallback(async () => {
    try {
      const result = await api.members();
      setMembers(result.members);
    } catch (err) {
      setError(errorText(err));
    }
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  async function add(body) {
    setError(null);
    setNotice(null);

    try {
      const result = await api.addMember(body);
      setNotice(
        result.cognitoUserCreated
          ? `${body.email} was invited. Cognito emailed them a temporary password.`
          : `${body.email} was added to your organization.`
      );
      await load();
      return true;
    } catch (err) {
      setError(errorText(err));
      return false;
    }
  }

  async function update(sub, changes) {
    setError(null);

    try {
      await api.updateMember(sub, changes);
      await load();
    } catch (err) {
      setError(errorText(err));
    }
  }

  return (
    <div className="mx-auto max-w-6xl px-4 py-6">
      <PageHeader
        title="Members"
        description="Members can use the assistant. Organization admins can also manage documents, members and logs."
      />
      <ErrorBanner error={error} onClose={() => setError(null)} />
      {notice && (
        <div className="mb-4 rounded-lg border border-emerald-200 bg-emerald-50 px-4 py-3 text-sm text-emerald-800">{notice}</div>
      )}
      <MemberTable members={members} onAdd={add} onUpdate={update} />
    </div>
  );
}
