import SwiftUI

extension GalleryCatalog {
    /// The gallery entries this folder owns. One per screen and state on the board.
    static var requests: [GalleryEntry] {
        #if DEBUG
        RequestsGallery.entries
        #else
        []
        #endif
    }
}

#if DEBUG
private enum RequestsGallery {
    static var entries: [GalleryEntry] {
        [
            GalleryEntry("requests", state: "question", artboard: "10 Chat question") {
                let question = Sample.question()
                return RequestsGalleryHost(questions: [question]) { rig in
                    rig.model.updateQuestionDraft(for: question) { draft in
                        draft.toggleOption(0, for: question.questions[0], at: 0)
                    }
                }
            },
            GalleryEntry("requests", state: "question-multi", artboard: "10 Chat question") {
                let question = multiSelectQuestion
                return RequestsGalleryHost(questions: [question]) { rig in
                    rig.model.updateQuestionDraft(for: question) { draft in
                        draft.toggleOption(0, for: question.questions[0], at: 0)
                        draft.toggleOption(1, for: question.questions[0], at: 0)
                    }
                }
            },
            GalleryEntry("requests", state: "question-2-of-3", artboard: "10 Chat question") {
                let question = threeItemQuestion
                return RequestsGalleryHost(questions: [question]) { rig in
                    rig.model.updateQuestionDraft(for: question) { draft in
                        draft.toggleOption(0, for: question.questions[0], at: 0)
                        draft.toggleOption(0, for: question.questions[1], at: 1)
                        draft.pageIndex = 1
                    }
                }
            },
            GalleryEntry("requests", state: "secret", artboard: "11 Secret request") {
                let secret = Sample.secretRequest()
                return RequestsGalleryHost(secretRequests: [secret]) { rig in
                    rig.model.updateSecretDraft(for: secret) { draft in
                        draft.value = "test-placeholder"
                    }
                }
            },
            GalleryEntry("requests", state: "secret-editing-hosts", artboard: "11 Secret request") {
                let secret = SecretRequest(
                    id: SecretRequestID(Sample.uuid(201)),
                    environment: "staging",
                    name: "STRIPE_API_KEY",
                    hosts: ["api.stripe.com", "files.stripe.com"],
                    header: "X-Stripe-Key",
                    reason: "To call Stripe's test API from the checkout route.",
                    state: Open(.pending),
                    confirmedHosts: nil,
                    createdAt: Sample.ago(minutes: 2),
                    decidedAt: nil
                )
                return RequestsGalleryHost(secretRequests: [secret]) { rig in
                    rig.model.updateSecretDraft(for: secret) { draft in
                        draft.value = "test-placeholder"
                        draft.isAddingHost = true
                        draft.newHostText = "uploads.stripe.com"
                    }
                }
            },
            GalleryEntry("requests", state: "sending", artboard: "10 Chat question") {
                let question = singleItemQuestion
                return RequestsGalleryHost(questions: [question]) { rig in
                    _ = rig.service.holdNext(.answerQuestion)
                    rig.model.updateQuestionDraft(for: question) { draft in
                        draft.toggleOption(0, for: question.questions[0], at: 0)
                    }
                    rig.model.submitQuestion(question)
                }
            },
            GalleryEntry("requests", state: "failed", artboard: "10 Chat question") {
                let question = singleItemQuestion
                return RequestsGalleryHost(questions: [question]) { rig in
                    rig.service.onNext(.answerQuestion, .fail(.noAnswer))
                    rig.model.updateQuestionDraft(for: question) { draft in
                        draft.toggleOption(0, for: question.questions[0], at: 0)
                    }
                    rig.model.submitQuestion(question)
                }
            },
        ]
    }

    private static var singleItemQuestion: Question {
        Sample.question(
            id: QuestionID(Sample.uuid(110)),
            items: [Sample.questionItem()]
        )
    }

    private static var multiSelectQuestion: Question {
        Sample.question(
            id: QuestionID(Sample.uuid(111)),
            items: [
                QuestionItem(
                    question: "Which status codes should trigger a retry?",
                    header: "Retry targets",
                    options: [
                        .init(
                            label: "429 Too Many Requests",
                            description: "Recommended. Respects Retry-After when present.",
                            preview: "const RETRY_ON = [429, 502, 503]\n// Exponential backoff with jitter"
                        ),
                        .init(
                            label: "502 & 503 Gateway errors",
                            description: "Transient upstream failures from GitHub.",
                            preview: nil
                        ),
                        .init(
                            label: "500 Internal Server Error",
                            description: "May retry non-idempotent failures.",
                            preview: nil
                        ),
                    ],
                    multiSelect: true
                ),
            ]
        )
    }

    private static var threeItemQuestion: Question {
        Sample.question(
            id: QuestionID(Sample.uuid(112)),
            items: [
                Sample.questionItem(),
                Sample.secondQuestionItem,
                Sample.questionItem(
                    "Fix the same wait in sandbox-cap.test.ts?",
                    header: "Scope",
                    options: [
                        ("Yes, fix both", "One change across both suites."),
                        ("Only this test", "Keep the diff small."),
                    ]
                ),
            ]
        )
    }
}

/// Hosts `RequestsDock` at the bottom over a plain canvas, backed by a real `SampleService`.
@MainActor
private final class RequestsGalleryRig {
    let sessionID: SessionID
    let service: SampleService
    let model: RequestsModel

    init(questions: [Question], secretRequests: [SecretRequest]) {
        let session = Sample.session(
            title: secretRequests.isEmpty ? "Fix the flaky keep-alive test" : "Wire up Stripe checkout",
            run: .running("run-requests"),
            questions: questions,
            secretRequests: secretRequests
        )
        let service = SampleService(.inbox)
        service.update { state in
            state.store(session)
        }
        self.sessionID = session.id
        self.service = service
        self.model = RequestsModel(sessionID: session.id, service: service)
    }
}

private struct RequestsGalleryHost: View {
    let questions: [Question]
    let secretRequests: [SecretRequest]
    private let prepare: (RequestsGalleryRig) -> Void

    @State private var rig: RequestsGalleryRig
    @State private var prepared = false

    init(
        questions: [Question] = [],
        secretRequests: [SecretRequest] = [],
        prepare: @escaping (RequestsGalleryRig) -> Void = { _ in }
    ) {
        self.questions = questions
        self.secretRequests = secretRequests
        self.prepare = prepare
        _rig = State(initialValue: RequestsGalleryRig(questions: questions, secretRequests: secretRequests))
    }

    var body: some View {
        DSColor.background
            .ignoresSafeArea()
            .overlay(alignment: .bottom) {
                RequestsDock(
                    model: rig.model,
                    questions: questions,
                    secretRequests: secretRequests
                )
                .padding(.horizontal, DSSpacing.dockMargin)
                .padding(.bottom, DSSpacing.xxl)
                .ignoresSafeArea(.container, edges: .bottom)
            }
            .task {
                guard !prepared else { return }
                prepared = true
                prepare(rig)
            }
    }
}
#endif
