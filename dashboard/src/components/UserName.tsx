import { splitUserId } from "../lib/identity";

interface UserNameProps {
  email: string;
  /** Namespace shared by most of surrounding list, left implicit. */
  mainNamespace?: string | null;
  className?: string;
}

/** Identity as local part plus namespace tag when it differs from mainNamespace. */
export function UserName({ email, mainNamespace = null, className }: UserNameProps) {
  const { local, namespace } = splitUserId(email);
  const foreign = namespace !== null && namespace !== mainNamespace;

  return (
    <span className={`inline-flex min-w-0 max-w-full items-baseline gap-2 ${className ?? ""}`} title={email}>
      <span className="truncate">{local}</span>
      {foreign && (
        <span className="shrink-0 rounded bg-surface-raised px-1.5 py-0.5 font-mono text-[0.6875rem] text-text-faint">
          @{namespace}
        </span>
      )}
    </span>
  );
}
