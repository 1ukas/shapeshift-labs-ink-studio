use crate::schema::asset_values;
use crate::schema::formula_ops::*;

#[derive(Clone, Copy, PartialEq)]
pub enum Value {
    None,
    Number(f64),
    Bool(bool),
    Text(u32),
}

impl Value {
    pub fn of(tag: f64, payload: f64) -> Self {
        match tag as u32 {
            asset_values::NUMBER => Self::Number(payload),
            asset_values::BOOL => Self::Bool(payload != 0.0),
            asset_values::TEXT => Self::Text(payload as u32),
            _ => Self::None,
        }
    }

    pub fn number(self) -> f64 {
        match self {
            Self::Number(value) => value,
            Self::Bool(value) => f64::from(value),
            _ => f64::NAN,
        }
    }

    // The text with number zero is the empty one.
    pub fn is_true(self) -> bool {
        match self {
            Self::None => false,
            Self::Number(value) => value != 0.0 && !value.is_nan(),
            Self::Bool(value) => value,
            Self::Text(id) => id != 0,
        }
    }

    pub fn encoded(self) -> [f64; 2] {
        match self {
            Self::None => [f64::from(asset_values::NONE), 0.0],
            Self::Number(value) => [f64::from(asset_values::NUMBER), value],
            Self::Bool(value) => [f64::from(asset_values::BOOL), f64::from(value)],
            Self::Text(id) => [f64::from(asset_values::TEXT), f64::from(id)],
        }
    }
}

fn combined(op: u32, a: Value, b: Value) -> Value {
    let (x, y) = (a.number(), b.number());
    match op {
        OR => Value::Bool(a.is_true() || b.is_true()),
        AND => Value::Bool(a.is_true() && b.is_true()),
        EQUAL => Value::Bool(a == b),
        DIFFERENT => Value::Bool(a != b),
        AT_MOST => Value::Bool(x <= y),
        AT_LEAST => Value::Bool(x >= y),
        LESS => Value::Bool(x < y),
        MORE => Value::Bool(x > y),
        ADD => Value::Number(x + y),
        SUBTRACT => Value::Number(x - y),
        MULTIPLY => Value::Number(x * y),
        DIVIDE => Value::Number(x / y),
        MIN => Value::Number(x.min(y)),
        _ => Value::Number(x.max(y)),
    }
}

// Runs a formula in postfix order. Every step is a pair: what to do and with what.
pub fn evaluate(steps: &[f64], params: &[Value], stack: &mut Vec<Value>) -> Value {
    stack.clear();
    for step in steps.chunks_exact(2) {
        let result = match step[0] as u32 {
            PUSH_NUMBER => Value::Number(step[1]),
            PUSH_TEXT => Value::Text(step[1] as u32),
            PUSH_PARAM => params[step[1] as usize],
            op => {
                let last = stack.pop().unwrap_or(Value::None);
                match op {
                    NEGATE => Value::Number(-last.number()),
                    NOT => Value::Bool(!last.is_true()),
                    _ => combined(op, stack.pop().unwrap_or(Value::None), last),
                }
            }
        };
        stack.push(result);
    }
    stack.pop().unwrap_or(Value::None)
}
