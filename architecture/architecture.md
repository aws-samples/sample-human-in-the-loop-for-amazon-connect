# Architecture

The demo runs an AI self-service call in Amazon Connect, using the Agentic CX Designer flow `HITLmain`. When a bill credit is too large for the AI to apply on its own, the call pauses: a case and an approval task go to a human approver, and the AI resumes with the decision, either live while the caller holds or on an automated callback. Two CDK stacks deploy it: `ConnectHitlDemo` (the contact center) and `ConnectHitlDemoAgent` (the AI agent, flows, phone number and callback), with a manual step between them to create the Agentic CX Designer API key.

## 1. AWS architecture

Solid arrows are runtime traffic, numbered in process order. Dotted arrows are deploy-time actions by custom resources. Plain lines are static relationships (association, encryption).

```mermaid
---
config:
  flowchart:
    useMaxWidth: false
    nodeSpacing: 35
    rankSpacing: 70
---
flowchart TB
  Caller(["Customer<br/>calls in"])
  Caller2(["Customer<br/>gets callback"])
  Approver(["Approver<br/>agent workspace"])
  App["Agentic CX Designer<br/>hitl-app, flow HITLmain"]
  EB["EventBridge<br/>default bus"]

  subgraph S2["Stack ConnectHitlDemoAgent (step 3)"]
    subgraph S2F["Number and contact flows"]
      Phone["Phone number<br/>GB DID"]
      FIn["Flow<br/>HITL-Refund-Inbound"]
      FTask["Flow<br/>HITL-Approval-Task"]
    end
    subgraph S2C["Callback"]
    Rule["EventBridge rule<br/>case decision"]
    LDec["Lambda<br/>CaseDecision"]
    Sched["EventBridge schedule<br/>every 5 min"]
    LRec["Lambda<br/>Reconciler"]
    DDB["DynamoDB<br/>callback ledger"]
    FOut["Flow<br/>HITL-Refund-Outcome"]
    DLQ["SQS<br/>dead-letter queue"]
    KMS2["KMS key<br/>dead-letter queue"]
    CW["CloudWatch alarm<br/>and log groups"]
    end
    subgraph S2D["Deploy-time only: custom resources"]
      Acxd["Lambda AcxdDeploy<br/>Custom::<br/>AcxdAppDeployment"]
      LkF["Lambda FlowsLookup<br/>Custom::ConnectLookup"]
      PNF["Lambda FlowAssociation<br/>Custom::<br/>PhoneNumberContactFlow"]
      IAM2["IAM role per Lambda"]
    end
  end

  subgraph S1["Stack ConnectHitlDemo (step 1)"]
    subgraph S1R["Users and approval routing"]
      Queue["Queue<br/>HITL-Billing-Approvals<br/>Routing profile<br/>HITL-Approvers<br/>User hitl.approver"]
      AdminU["User hitl.admin"]
    end
    subgraph S1C["Instance and Cases"]
      Instance["Amazon Connect instance<br/>Contact Lens, flow logs"]
      Cases["Amazon Connect Cases<br/>HITL Refund Approval"]
      Profiles["Customer Profiles"]
    end
    subgraph S1S["Storage"]
      S3["S3 storage and<br/>access-logs buckets"]
      KMS1["KMS key<br/>storage and secrets"]
    end
    subgraph S1D["Deploy-time only: custom resources and secrets"]
      Secrets["Secrets Manager<br/>user passwords and<br/>ACXD API key, encrypted<br/>by the storage KMS key"]
      CCfg["Lambda CasesConfig<br/>Custom::CasesModelConfig"]
      LkA["Lambda AdminLookup<br/>Custom::ConnectLookup"]
      IAM1["IAM role per Lambda"]
    end
  end

  %% Runtime, numbered in process order
  Caller -->|"(1) calls"| Phone
  Phone -->|"(2)"| FIn
  App <-->|"(3) AI conversation<br/>(9a) live resume"| FIn
  FIn <-->|"(4) CreateCase<br/>(9a) Wait event"| Cases
  FIn -->|"(5) CreateTask"| FTask
  FTask -->|"(6) to queue"| Queue
  Queue -->|"(7) route task"| Approver
  Cases <-->|"(8) review, save decision"| Approver
  Cases -->|"(9b) event stream"| EB
  EB -->|"(10)"| Rule
  Rule -->|"(10)"| LDec
  Cases <-->|"(11) check case"| LDec
  LDec -->|"(11) claim"| DDB
  LDec -->|"(12) outbound call"| FOut
  FOut -->|"(13) press 1"| Caller2
  App <-->|"(13) AI resume"| FOut
  Sched -->|"(14)"| LRec
  Cases <-->|"(14) sweep"| LRec
  LRec -->|"(14) attempts"| DDB
  LRec -->|"(14) retry call"| FOut
  Rule -->|"(15) undeliverable"| DLQ
  LDec -->|"(15) failed"| DLQ
  DLQ --> CW
  Instance -->|"recordings"| S3

  %% Static relationships
  Instance --- Cases
  Cases --- Profiles
  KMS1 --- S3
  KMS2 --- DLQ

  %% Deploy time
  Acxd -.->|"read API key"| Secrets
  Acxd -.->|"deploy HITLmain"| App
  Acxd -.->|"app IDs"| FIn
  LkF -.->|"hold music"| FIn
  PNF -.->|"associate"| Phone
  LkA -.->|"profile ARNs"| AdminU
  CCfg -.->|"options, event stream"| Cases

  classDef person fill:#eaf7ea,stroke:#2e7d32,color:#000
  classDef ext fill:#f3f3f3,stroke:#666,color:#000
  classDef rt fill:#e8f1fb,stroke:#1f6fb2,color:#000
  classDef cr fill:#fff4e5,stroke:#c77700,stroke-dasharray:4 3,color:#000
  class Caller,Caller2,Approver person
  class EB,App ext
  class Instance,Queue,AdminU,Cases,Profiles,S3,KMS1,Secrets rt
  class Phone,FIn,FTask,FOut,Rule,Sched,LDec,LRec,DDB,DLQ,KMS2,CW rt
  class LkA,CCfg,Acxd,LkF,PNF,IAM1,IAM2 cr
  style S1 fill:#fbfbfb,stroke:#1f6fb2
  style S2 fill:#fbfbfb,stroke:#6a1fb2
  style S1D fill:#fffaf2,stroke:#c77700,stroke-dasharray:4 3
  style S1C fill:#ffffff,stroke:#9bbbd9
  style S1R fill:#ffffff,stroke:#9bbbd9
  style S1S fill:#ffffff,stroke:#9bbbd9
  style S2F fill:#ffffff,stroke:#b9a0d6
  style S2C fill:#ffffff,stroke:#b9a0d6
  style S2D fill:#fffaf2,stroke:#c77700,stroke-dasharray:4 3
```

1. The customer calls the claimed GB number.
2. The number is associated with `HITL-Refund-Inbound`.
3. The inbound flow hands the call to the AI agent (`HITLmain` in `hitl-app`, production deployment). A large credit comes back as the `Escalation` branch, with the dispute in context variables.
4. The flow creates a case from the `HITL Refund Approval` template (`approvalStatus=pending`, `holdOutcome=holding`) and links the call to it.
5. The flow creates a task that runs `HITL-Approval-Task`, carrying the `caseId`.
6. The task flow links the task to the case and transfers it to `HITL-Billing-Approvals` (24/7 hours `HITL-Always-Open`).
7. The `HITL-Approvers` routing profile (task channel only, one at a time) delivers the task to `hitl.approver` in the agent workspace (security profile `HITL-Approver`).
8. The approver reviews the linked case, sets *Approval decision* (and *Approved credit* for an approval) and saves.
9. The decision goes out two ways. (9a) If the caller is still holding, the inbound flow's Wait block receives the case event and resumes the AI with the decision. (9b) Cases always publishes the change to the EventBridge default bus.
10. The rule `connect-hitl-demo-callback-case-decision` matches `CASE.UPDATED` with a changed `approvalStatus` on this template and invokes the CaseDecision Lambda.
11. The Lambda skips the case if the decision was delivered live or the caller is still connected. Otherwise it validates the number (E.164, `+44` prefix) and claims the attempt in the DynamoDB ledger.
12. It calls `StartOutboundVoiceContact` on the instance, which runs `HITL-Refund-Outcome` with the demo number as caller ID.
13. The customer presses 1 and the AI agent tells them the decision (`resumeMode=callback`).
14. Every 5 minutes the Reconciler catches decided cases whose event was missed, and retries unanswered callbacks (3 attempts, 10 minutes apart, 24-hour hard stop).
15. Undeliverable events (rule) and failed async invocations (Lambda) go to the dead-letter queue, which has its own KMS key and raises the CloudWatch alarm.

Deploy time:

- CloudFormation invokes five custom resource Lambdas. They look up the default Admin and Basic Routing profiles (for `hitl.admin`) and the hold-music prompt by name, set the Cases single-select options and turn on the case event stream, deploy `HITLmain` into Agentic CX Designer with the API key from Secrets Manager, and point the number at the inbound flow.
- Each Lambda has its own IAM role. The two callback Lambdas share `CallbackRole`.
- Not drawn: the user passwords reach Connect through CloudFormation dynamic references, and the manual README step 2 (signed in as `hitl.admin`: create the workspace, app and API key, then edit the secret).
- The step 3 stack reads step 1 values with `Fn::GetStackOutput`, not exports.
- The models are set inside `HITLmain` (Claude Haiku 4.5 for the generative steps, Nova 2 Lite on the split nodes) and run in Agentic CX Designer.

## 2. Caller journey through Connect

Dotted arrows show a contact flow running `HITLmain` and getting its result back, the task contact, the live Wait-block link and retries.

```mermaid
---
config:
  flowchart:
    useMaxWidth: false
    nodeSpacing: 30
    rankSpacing: 45
---
flowchart TD
  Start(["Customer calls<br/>the demo number"]) --> Setup["HITL-Refund-Inbound setup<br/>logs, voice, recording,<br/>Contact Lens, errors continue"]
  Setup --> AI1["AI agent block 1<br/>HITLmain, callerPhone"]

  subgraph HM["HITLmain in hitl-app, Agentic CX Designer"]
    H0{"approvalStatus<br/>in context?"}
    H2["Demo data, then<br/>generative journey,<br/>Claude Haiku 4.5: expected<br/>amount and reason, confirm"]
    H2E["Says: having trouble,<br/>please call back"]
    H4["Fixed values:<br/>expected £100, credit £400<br/>then summary"]
    H5{"Under £20, or up to £50<br/>on a bill over £500?"}
    H6["Says: credit applied"]
    H7(["Escalate: says an<br/>approver will look,<br/>returns Escalation"])
    H8{"Decision value"}
    H9["Says: approved,<br/>credit applied"]
    H10["Says: partial<br/>credit applied"]
    H11["Says: not agreed,<br/>case ID logged"]
    H12["Says: no<br/>decision yet"]
    HT(["terminate"])
    H0 -->|"no: first call"| H2
    H2 -->|"timeout or failure"| H2E --> HT
    H2 -->|"DisputeCaptured"| H4 --> H5
    H5 -->|"yes"| H6 --> HT
    H5 -->|"no, always for the demo"| H7
    H0 -->|"yes: resume"| H8
    H8 -->|"approved"| H9 --> HT
    H8 -->|"partial"| H10 --> HT
    H8 -->|"rejected"| H11 --> HT
    H8 -->|"other"| H12 --> HT
  end
  AI1 <-.->|"runs"| H0

  AI1 -->|"default, error,<br/>input timeout"| Sorry1["Says: something<br/>went wrong,<br/>please call back"]
  AI1 -->|"NoMatchingCondition"| Disc
  Sorry1 --> Disc
  AI1 -->|"Escalation"| CreateCase["Save context as attributes<br/>CreateCase: pending,<br/>holding, set caseId<br/>errors continue"]
  CreateCase --> CreateTask["CreateTask<br/>Refund approval, runs<br/>HITL-Approval-Task"]
  CreateTask -->|"error"| Disc
  CreateTask -->|"ok"| Avail{"Approvers<br/>available?"}
  Avail -->|"none"| Timeout
  Avail -->|"1 or more,<br/>or metric error"| Wait["Wait on the case<br/>max 120 s, for approved,<br/>partial or rejected"]

  Wait -->|"Continue: runs<br/>while waiting"| Loop{"Hold loop,<br/>up to 6 times"}
  Loop -->|"continue or error"| Hold["Says: approver is<br/>reviewing, then<br/>hold music"]
  Hold -->|"ok, or music error"| Loop
  Hold -->|"message error"| Timeout
  Loop -->|"done looping"| Disc

  Wait -->|"Decision event"| GetCase{"GetCase: decision<br/>and approved credit"}
  Wait -->|"120 s passed<br/>or error"| Timeout
  GetCase -->|"not found or error"| Timeout
  GetCase -->|"ok"| Resumed["Set decision attributes<br/>UpdateCase: holdOutcome<br/>resumed"]
  Resumed --> AI2["AI agent block 2<br/>HITLmain, resumeMode<br/>live"]
  H0 <-.->|"runs"| AI2
  AI2 -->|"any outcome"| Disc

  Timeout["UpdateCase: holdOutcome<br/>timeout. Says: we<br/>will call you back"] --> Disc(["Caller disconnected"])

  subgraph TF["HITL-Approval-Task and the approver"]
    T1["GetCase links task<br/>to case, set queue<br/>HITL-Billing-Approvals"]
    T3["Transfer to queue"]
    TEnd(["Task flow ends"])
    T5["Routed via<br/>HITL-Approvers. Approver<br/>accepts, case opens"]
    T6{"Approval<br/>decision"}
    T7["Enter Approved credit<br/>required by case rule"]
    T8["Save the case"]
    T1 -->|"set queue error"| TEnd
    T1 -->|"ok"| T3
    T3 -->|"at capacity or error"| TEnd
    T3 -->|"queued"| T5 --> T6
    T6 -->|"Approved or<br/>Partially approved"| T7 --> T8
    T6 -->|"Rejected"| T8
  end
  CreateTask -.->|"task contact"| T1
  Wait <-.->|"live: listens for<br/>the saved decision"| T8

  subgraph CB["Callback: CaseDecision and Reconciler Lambdas"]
    E1["EventBridge rule<br/>CASE.UPDATED,<br/>approvalStatus changed"]
    R1["Reconciler, every 5 min<br/>open decided cases<br/>from the last 60 min"]
    P1{"Decided, open, not live,<br/>caller gone?"}
    P3{"E.164 number<br/>starting +44?"}
    P4{"Ledger claim won?"}
    Skip(["Skip"])
    Term(["Ledger<br/>FAILED_NO_NUMBER or<br/>BLOCKED_DESTINATION"])
    Dial["StartOutboundVoiceContact<br/>HITL-Refund-Outcome<br/>attempt n"]
    DialErr["Dial error: release<br/>claim and retry, then<br/>dead-letter queue"]
    E1 --> P1
    R1 --> P1
    P1 -->|"no"| Skip
    P1 -->|"yes"| P3
    P3 -->|"no"| Term
    P3 -->|"yes"| P4
    P4 -->|"no: duplicate"| Skip
    P4 -->|"yes"| Dial
    Dial -->|"error"| DialErr
    DialErr -.->|"EventBridge and<br/>Lambda retries"| E1
  end
  T8 -->|"case event stream"| E1

  subgraph OF["HITL-Refund-Outcome, the callback"]
    U1["Logs, voice, recording<br/>GetCase links the call"]
    U2{"Pressed 1?<br/>asked twice, 8 s"}
    U4["Set callbackReached true"]
    AI3["AI agent block 3<br/>HITLmain, resumeMode<br/>callback"]
    U5{"finalAttempt?"}
    U6["Says: missed you,<br/>please call us back"]
    U7["Says: missed you,<br/>we will try again"]
    U8["Says: having trouble,<br/>we will be in touch"]
    UEnd(["Callback disconnected"])
    U1 --> U2
    U2 -->|"1"| U4 --> AI3
    U2 -->|"no input, other<br/>key or error"| U5
    AI3 -->|"error"| U8 --> UEnd
    AI3 -->|"other outcomes"| UEnd
    U5 -->|"true"| U6 --> UEnd
    U5 -->|"false"| U7 --> UEnd
  end
  Dial --> U1
  H0 <-.->|"runs"| AI3

  subgraph RT["Reconciler follow-up, every 5 min"]
    F0{"Within 24 h of<br/>first attempt?"}
    F1{"callbackReached<br/>set by the call?"}
    F2{"3 attempts made?"}
    F3{"10 min since<br/>the call ended?"}
    F4{"Case unchanged,<br/>number valid?"}
    Expired(["Stop: hard limit"])
    Reached(["Ledger REACHED"])
    NotReached(["Ledger NOT_REACHED"])
    Superseded(["Ledger SUPERSEDED<br/>or NOT_REACHED"])
    F0 -->|"no"| Expired
    F0 -->|"yes"| F1
    F1 -->|"yes"| Reached
    F1 -->|"no"| F2
    F2 -->|"yes"| NotReached
    F2 -->|"no"| F3
    F3 -->|"not yet:<br/>next sweep"| F0
    F3 -->|"yes"| F4
    F4 -->|"no"| Superseded
  end
  Dial -->|"after the call ends"| F0
  F4 -->|"yes: attempt n+1"| Dial

  classDef ai fill:#f1e8fb,stroke:#6a1fb2,color:#000
  classDef human fill:#eaf7ea,stroke:#2e7d32,color:#000
  classDef lambda fill:#fff4e5,stroke:#c77700,color:#000
  classDef stop fill:#f3f3f3,stroke:#666,color:#000
  class AI1,AI2,AI3 ai
  class T5,T6,T7,T8 human
  class E1,R1,P1,P3,P4,Dial,DialErr,F0,F1,F2,F3,F4 lambda
  class Disc,TEnd,Skip,Term,UEnd,Expired,Reached,NotReached,Superseded,HT stop
  style HM fill:#faf6fe,stroke:#6a1fb2
  style TF fill:#f5fbf5,stroke:#2e7d32
  style CB fill:#fffaf2,stroke:#c77700
  style OF fill:#f4f8fd,stroke:#1f6fb2
  style RT fill:#fffaf2,stroke:#c77700
```

1. The setup blocks in both voice flows continue on error, so a failed voice or recording setting never drops the call.
2. AI agent block 1 runs `HITLmain`. On a first call (no `approvalStatus` in context), it loads fixed demo data and gathers the dispute with a generative journey. It then overrides the answers with fixed values (expected £100, credit £400) and writes a summary.
3. The threshold split is the agentic decision. Under £20, or up to £50 on a bill over £500, the AI applies the credit itself. Anything larger escalates. With the fixed £400 credit, the demo always escalates.
4. The `Escalation` branch saves the context as contact attributes, then creates the case (`pending`, `holding`) and an approval task. Case errors continue. A task error disconnects the caller with no further message.
5. `CheckMetricData` checks for Available approvers on `HITL-Billing-Approvals`. With none, the caller goes straight to the callback path: `holdOutcome=timeout` and "we will call you back".
6. Hold loop: the Wait block listens for up to 120 s for `approvalStatus` to become `approved`, `partial` or `rejected`. Meanwhile its Continue branch plays "approver is reviewing" and hold music, up to 6 times.
7. Live feedback loop: the approver's save wakes the Wait block. The flow reads the decision, sets `holdOutcome=resumed` and runs AI agent block 2 (`resumeMode=live`). `HITLmain` takes its resume branch and reads out the outcome (approved, partial, rejected, or no decision yet).
8. A timeout, a failed `GetCase` or a hold-message error all lead to `holdOutcome=timeout` and the callback promise. If the caller hangs up, the flow ends and the case stays `holding`. The callback still runs, because the Lambda checks that the original contact has disconnected.
9. Callback loop: every decision save also reaches the CaseDecision Lambda through EventBridge, and the Reconciler catches any event it missed. Live-delivered cases, callers still on the line, invalid or non-`+44` numbers and duplicate claims are filtered out before dialling.
10. `HITL-Refund-Outcome` asks twice for 1. Only pressing 1 sets `callbackReached=true` and runs AI agent block 3 (`resumeMode=callback`). Otherwise the caller hears "missed you", worded for the final attempt when `finalAttempt=true`.
11. Retry loop: after each callback, the Reconciler checks whether the customer was reached. It retries up to 3 attempts in total, at least 10 minutes apart, and only while the case is unchanged and the number is still valid. It stops for good 24 hours after the first attempt.
12. A failed dial releases the ledger claim and fails the invocation. Lambda retries it twice, then sends the event to the dead-letter queue. EventBridge retries events it cannot deliver up to 20 times within 1 hour, then sends them to the same queue.

## 3. Sequence: escalation, human decision and resume

```mermaid
---
config:
  sequence:
    useMaxWidth: false
---
sequenceDiagram
  autonumber
  actor C as Customer
  participant IN as Inbound flow<br/>HITL-Refund-Inbound
  participant AI as AI agent<br/>HITLmain
  participant CS as Connect Cases
  participant TK as Approval task<br/>HITL-Approval-Task
  actor AP as Approver
  participant EB as EventBridge
  participant LD as Lambda<br/>CaseDecision
  participant LR as Lambda<br/>Reconciler
  participant DB as DynamoDB<br/>ledger
  participant OUT as Callback<br/>HITL-Refund-Outcome

  C->>IN: Calls the demo number
  IN->>AI: AI agent block 1 with callerPhone
  AI->>C: Gathers expected amount and reason, confirms
  Note over AI: Fixed demo values, summary,<br/>threshold split
  alt Small credit, not reached with the demo £400
    AI->>C: Says the credit is applied
  else Needs human approval
    AI->>C: An approver needs to look at it
    AI-->>IN: Escalation with context variables
    IN->>CS: CreateCase, pending and holding, link call
    IN->>TK: CreateTask with caseId
    TK->>CS: GetCase, link task to case
    TK->>AP: Queue HITL-Billing-Approvals, routed to hitl.approver when Available
    alt Approver available
      loop Until decision or 120 s
        IN->>C: Approver is reviewing, hold music
      end
    else No approver available
      IN->>CS: UpdateCase holdOutcome timeout
      IN->>C: We will call you back, disconnect
    end
    AP->>CS: Sets Approval decision and credit, Save
    CS->>EB: Case event stream, CASE.UPDATED
    alt Caller still holding within 120 s
      CS-->>IN: Wait block Decision event
      IN->>CS: GetCase, then holdOutcome resumed
      IN->>AI: AI agent block 2, resumeMode live
      AI->>C: Approved, partial or rejected outcome
    else Timed out or caller hung up
      Note over IN,CS: On timeout the flow sets holdOutcome timeout and promises a callback
    end
    EB->>LD: Rule connect-hitl-demo-callback-case-decision
    LD->>CS: Check case and the original contact
    alt Delivered live or caller still connected
      Note over LD: Skip
    else Caller has left
      LD->>DB: Claim the case
      LD->>OUT: StartOutboundVoiceContact, attempt 1
      LD->>DB: Mark CALLED
      loop Until reached, 3 attempts, or 24 h
        OUT->>C: Press 1 to hear the update, asked twice
        alt Customer presses 1
          OUT->>AI: AI agent block 3, resumeMode callback
          AI->>C: Approved, partial or rejected outcome
        else No answer or no input
          OUT->>C: Sorry we missed you
        end
        LR->>DB: Every 5 min, scan placed callbacks
        LR->>OUT: DescribeContact, GetContactAttributes
        alt callbackReached is true
          LR->>DB: Mark REACHED
        else Not reached, 10 min passed, case unchanged
          LR->>OUT: StartOutboundVoiceContact, next attempt
        end
      end
    end
  end
  Note over CS,LR: Reconciler also sweeps decided cases from the last 60 min, in case an event was missed
```

1. Steps 1 to 4: the AI agent gathers the dispute and makes the threshold decision. The small-credit branch (4) exists in `HITLmain`, but the demo's fixed values never take it.
2. Steps 5 to 10: escalation creates the case and the task. The task reaches `hitl.approver` through the queue and routing profile.
3. Steps 11 to 13: the hold loop runs only when an approver is Available. Otherwise the caller is promised a callback straight away.
4. Steps 14 to 19: the approver's save is the human-in-the-loop step. The case event goes to the waiting inbound flow (16, live resume) and to EventBridge (15, callback).
5. Steps 20 to 24: the CaseDecision Lambda skips anything already delivered live. Otherwise it claims the case in the ledger and dials the customer.
6. Steps 25 to 32: the callback loop repeats until the customer presses 1, 3 attempts are used, or 24 hours pass. The Reconciler decides each retry from the outcome call's `callbackReached` attribute.

## 4. AWS architecture with AWS icons

A presentation version of diagram 1, drawn with the AWS Architecture Icons. The badges use the step numbers of diagram 5. Source: [04-aws-architecture-icons.drawio](04-aws-architecture-icons.drawio).

![AWS architecture with AWS icons](04-aws-architecture-icons.png)

| Step | What happens |
|------|--------------|
| 1 | The customer calls the GB number, and `HITL-Refund-Inbound` hands the call to `HITLmain` in Agentic CX Designer. |
| 2 | The credit is over the AI's limit, so `HITLmain` returns `Escalation` with the context. |
| 3, 6, 9 | These happen inside the inbound flow, so they are outlined badges on the `HITL-Refund-Inbound` box rather than on an arrow: 3 saves the context into contact attributes, 6 is the Wait block holding the caller for up to 120 s, and 9 promises a callback. |
| 4 | The flow creates the case and links the call. |
| 5 | The flow creates the task, and `HITL-Approval-Task` queues it in `HITL-Billing-Approvals`. |
| 7 | `HITL-Approvers` routes the task to `hitl.approver`, who saves the decision on the case. The case update wakes the waiting flow. |
| 8 | The flow resumes `HITLmain` live. |
| 10 | Cases sends the change to the default event bus. The rule invokes CaseDecision, which claims the callback in DynamoDB. |
| 11 | CaseDecision (or the Reconciler, for a retry or a missed event) starts `HITL-Refund-Outcome`, which calls the customer from the demo number. |
| 12 | The customer presses 1, and `HITLmain` gives the decision. |

Deploy-time custom resources are listed in their own group but not wired. Connect sub-resources that have no AWS icon of their own (flows, phone number, Cases, Customer Profiles, routing, Agentic CX Designer) use the Amazon Connect icon.

## 5. Simplified flow

A one-slide version of diagram 2. It shows the main path and leaves out the error branches. Source: [05-simplified-flow.drawio](05-simplified-flow.drawio).

![Simplified flow](05-simplified-flow.png)

| Step | What happens |
|------|--------------|
| 1, 2 | The AI agent gathers the dispute using the fixed demo data. The credit is over its limit, so it exits through the `Escalation` branch. |
| 3 to 5 | The flow saves the context, creates the case and creates the task. With no approver Available, it goes straight to 9. |
| 6 | The Wait block holds the caller for up to 120 s, with a message and hold music. |
| 7 | The approver gets the task, opens the linked case and saves the decision. |
| 8 | The flow resumes the AI agent live, and it tells the caller the outcome. |
| 9 | With no decision in 120 s, the caller is promised a callback. |
| 10 to 12 | Each decision save raises a case event. If the caller has left, CaseDecision calls them back, and the AI agent gives the decision once they press 1. |
