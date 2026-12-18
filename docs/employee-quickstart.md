# ORBO employee quickstart

Welcome. This is the one page to read before you start using ORBO. It takes five minutes.

## 1. Sign in

Open the address your administrator gave you (for example `https://orbo.yourcompany.example`) in
a current Chrome, Edge, Safari or Firefox — or open the ORBO desktop app.

- You sign in with your **work account** through your company's identity provider. There is no
  password to create and no self sign-up: if your address is not admitted by the deployment, the
  sign-in page tells you so.
- If your administrator enabled enterprise SSO, the page shows your company's sign-in button.

## 2. The first-run wizard

The first time you sign in, ORBO walks you through four short steps:

1. **Welcome** — what ORBO is: your personal assistant and the team of Bots you can hand work to.
2. **Model** — nothing to enter. Your administrator connects the model on the deployment, so there
   are no API keys for you to type. The step tells you whether the model runtime is answering; if
   it is not, your administrator is the one who connects it.
3. **Before you start** — three facts you acknowledge before you continue:
   - Bots act under the rules your deployment sets (boundaries, approvals, skills). Anything a
     rule does not allow is refused, and the refusal is recorded.
   - Every action a Bot takes is written to the deployment's audit trail with who started it, so
     administrators can see what happened and why.
   - Credentials and account connections are encrypted at rest on the deployment. Your
     conversations are private to you; a Bot you publish to the team keeps each person's chats
     private.
4. **Choose your first Bot** — pick one from the roster your deployment publishes. The first
   message you send to it opens your first conversation. You can change your mind or create your
   own Bots any time.

Tick the acknowledgement to unlock **Continue**. Nothing is saved until you press **Get started**
on the last step.

## 3. What you can do once you are in

- **Talk to DIYA and your Bots.** DIYA is the boss Bot: ask it for something and it routes the work
  to the right specialist or hands it on. Your conversations live under **Chat**.
- **Find the team's Bots.** The **Bots** page lists the Bots you can use: your own, public Bots,
  and Bots their owners published to the team or to you. Open one to start a private chat with it.
- **Publish a Bot for the team (if you are allowed).** On a Bot's **Sharing** page you can publish
  it to the whole team or to named people and groups, or copy a link to it. Publishing does not
  change who else can see it, and you can unpublish at any time. Each person's chat with your Bot
  stays private to them — you cannot read it.
- **Connect your accounts.** **Settings → Connected accounts** links your Google, Notion or other
  accounts. ORBO asks your permission before a Bot uses a connector on your behalf, and remembers
  your answer per Bot until you clear it on that page.
- **Give a Bot what it needs.** **Settings → Credentials** stores passwords a Bot may need (for
  example a shared site login). Credentials are write-only: nobody, including you, can read them
  back, and they never appear in a transcript.
- **Know when something is refused.** If a Bot is not allowed to do something, it says so in the
  conversation and the refusal is on the audit trail with the rule that caused it. Ask your
  administrator if a rule is blocking real work.

## 4. Your administrator

- **Who is in charge:** your administrator is named in the welcome message or on the sign-in
  page. They decide who can join, what Bots may reach, and which model the deployment uses.
- **Getting help:** use the internal support address your administrator gave you (it is shown in
  the app when something breaks). Do not file public issues.
- **Privacy:** the deployment's privacy notice is owned by your administrator; the software's data
  flows are described in [privacy.md](privacy.md). Conversations are private to the person having
  them; a Bot you publish to the team keeps each person's chats private.

## 5. On a computer you do not own

ORBO runs in the browser at the address above. If you install the desktop app, it keeps its own
local copy of the deployment on your machine; sign out on a shared machine when you are done.
