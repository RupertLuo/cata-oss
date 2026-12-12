use serde::Deserialize;
use serde_json::Value;

#[derive(Deserialize)]
struct AnswerHistory {
    questions: Vec<AnsweredQuestion>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct AnsweredQuestion {
    question: String,
    is_secret: bool,
    answers: Vec<String>,
}

pub(super) fn answers(output: &Value) -> Option<Vec<(String, String)>> {
    let history: AnswerHistory = serde_json::from_str(output.as_str()?).ok()?;
    Some(
        history
            .questions
            .into_iter()
            .map(|question| {
                let value = if question.is_secret {
                    "[provided]".to_string()
                } else {
                    question.answers.join("、")
                };
                (question.question, value)
            })
            .collect(),
    )
}
