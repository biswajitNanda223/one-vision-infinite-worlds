import { useState } from "react";
import { userIdFor } from "../lib/identity.ts";

export function SignIn({ onSignIn }: { onSignIn: (name: string) => void }) {
  const [name, setName] = useState("");
  const valid = userIdFor(name) !== "";
  return (
    <section className="page narrow">
      <h1>Welcome to ShowTime</h1>
      <p className="muted">
        Tell us your name to start booking. (This demo has no passwords: the server trusts
        an <code>x-user-id</code> header, which a real deployment replaces with a signed
        token.)
      </p>
      <form
        onSubmit={(e) => {
          e.preventDefault();
          if (valid) onSignIn(name.trim());
        }}
      >
        <label>
          Your name
          <input
            value={name}
            onChange={(e) => setName(e.target.value)}

            autoComplete="name"
            maxLength={40}
          />
        </label>
        <button className="primary" type="submit" disabled={!valid}>
          Continue
        </button>
      </form>
    </section>
  );
}
