#if DEBUG
import SwiftUI

extension GalleryCatalog {
    static var requests: [GalleryEntry] {
        [
            GalleryEntry("requests", state: "question") { asking(Sample.question()) },
            GalleryEntry("requests", state: "question-multi") {
                asking(multiSelectQuestion, picking: [0, 1])
            },
            GalleryEntry("requests", state: "question-2-of-3") {
                asking(threeItemQuestion) { model, _ in
                    model.updateQuestionDraft(for: threeItemQuestion) { draft in
                        draft.toggleOption(0, for: threeItemQuestion.questions[1], at: 1)
                        draft.pageIndex = 1
                    }
                }
            },
            GalleryEntry("requests", state: "secret") {
                let secret = Sample.secretRequest()
                return GalleryChat(SampleState.retryChat.changing { $0.secretRequests = [secret] }, play: { rig in
                    rig.app.requests.model(for: rig.chat.id).setSecretValue("test-placeholder", for: secret)
                })
            },
            GalleryEntry("requests", state: "secret-saved") {
                GalleryChat(SampleState.retryChat.changing {
                    $0.secretRequests = [
                        Sample.secretRequest(
                            name: "OPENAI_API_KEY", hosts: ["api.openai.com"], saved: true,
                            reason: "To write the product descriptions the seed script asks for.")
                    ]
                })
            },
            GalleryEntry("requests", state: "sending") {
                asking(singleItemQuestion) { model, service in
                    _ = service.holdNext(.answerQuestion)
                    model.submitQuestion(singleItemQuestion)
                }
            },
            GalleryEntry("requests", state: "failed") {
                asking(singleItemQuestion) { model, service in
                    service.onEvery(.answerQuestion, .fail(.noAnswer))
                    model.submitQuestion(singleItemQuestion)
                }
            },
        ]
    }

    /// A chat with `question` open and `options` of its first part picked.
    private static func asking(
        _ question: Question, picking options: [Int] = [0], then act: (RequestsModel, SampleService) -> Void = { _, _ in }
    ) -> GalleryChat {
        GalleryChat(SampleState.retryChat.changing { $0.questions = [question] }) { rig in
            let model = rig.app.requests.model(for: rig.chat.id)
            model.updateQuestionDraft(for: question) { draft in
                for option in options { draft.toggleOption(option, for: question.questions[0], at: 0) }
            }
            act(model, rig.service)
        }
    }

    private static let singleItemQuestion = Sample.question(items: [Sample.questionItem()])

    private static let multiSelectQuestion = Sample.question(items: [
        QuestionItem(
            question: "Which status codes should trigger a retry?", header: "Retry targets",
            options: [
                .init(
                    label: "429 Too Many Requests", description: "Recommended. Respects Retry-After when present.",
                    preview: "const RETRY_ON = [429, 502, 503]\n// Exponential backoff with jitter"),
                .init(
                    label: "502 & 503 Gateway errors", description: "Transient upstream failures from GitHub.",
                    preview: nil),
                .init(
                    label: "500 Internal Server Error", description: "May retry non-idempotent failures.", preview: nil),
            ], multiSelect: true)
    ])

    private static let threeItemQuestion = Sample.question(items: [
        Sample.questionItem(), Sample.secondQuestionItem,
        Sample.questionItem(
            "Fix the same wait in sandbox-cap.test.ts?", header: "Scope",
            options: [
                ("Yes, fix both", "One change across both suites."), ("Only this test", "Keep the diff small."),
            ]),
    ])
}
#endif
