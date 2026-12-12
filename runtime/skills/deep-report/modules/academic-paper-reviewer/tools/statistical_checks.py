"""Small, stateless calculations for independent manuscript review."""

from __future__ import annotations

import math
import re
from fractions import Fraction


class CannotVerify(ValueError):
    """The supplied manuscript facts do not license the requested check."""


_STATE_BUDGET = 200_000
_ELEMENT_BUDGET = 2_000_000
_WORK_BUDGET = 5_000_000
_MAX_P_MAGNITUDE = 10_000_000
_DECIMAL = re.compile(r"^-?(?:\d+\.\d+|\.\d+|\d+)$")


def _betacf(a: float, b: float, x: float) -> float:
    tiny = 1e-300
    qab, qap, qam = a + b, a + 1.0, a - 1.0
    c = 1.0
    d = 1.0 - qab * x / qap
    d = 1.0 / (tiny if abs(d) < tiny else d)
    value = d
    for index in range(1, 20_000):
        doubled = 2 * index
        numerator = index * (b - index) * x / ((qam + doubled) * (a + doubled))
        d = 1.0 + numerator * d
        c = 1.0 + numerator / c
        d = 1.0 / (tiny if abs(d) < tiny else d)
        c = tiny if abs(c) < tiny else c
        value *= d * c
        numerator = -(a + index) * (qab + index) * x / (
            (a + doubled) * (qap + doubled)
        )
        d = 1.0 + numerator * d
        c = 1.0 + numerator / c
        d = 1.0 / (tiny if abs(d) < tiny else d)
        c = tiny if abs(c) < tiny else c
        change = d * c
        value *= change
        if abs(change - 1.0) < 1e-14:
            return value
    raise CannotVerify("cannot verify: incomplete beta calculation did not converge")


def _regularized_beta(a: float, b: float, x: float, complement: float) -> float:
    if x <= 0.0:
        return 0.0
    if complement <= 0.0:
        return 1.0
    front = math.exp(
        math.lgamma(a + b)
        - math.lgamma(a)
        - math.lgamma(b)
        + a * math.log(x)
        + b * math.log(complement)
    )
    if x < (a + 1.0) / (a + b + 2.0):
        return front * _betacf(a, b, x) / a
    return 1.0 - front * _betacf(b, a, complement) / b


def _regularized_gamma_q(a: float, x: float) -> float:
    if a <= 0.0 or x < 0.0:
        raise CannotVerify("cannot verify: invalid chi-square parameters")
    if x == 0.0:
        return 1.0
    if x < a + 1.0:
        term = total = 1.0 / a
        current = a
        for _ in range(20_000):
            current += 1.0
            term *= x / current
            total += term
            if abs(term) < abs(total) * 1e-15:
                return 1.0 - total * math.exp(-x + a * math.log(x) - math.lgamma(a))
        raise CannotVerify("cannot verify: incomplete gamma calculation did not converge")
    tiny = 1e-300
    base = x + 1.0 - a
    c = 1.0 / tiny
    d = 1.0 / base
    value = d
    for index in range(1, 20_000):
        numerator = -index * (index - a)
        base += 2.0
        d = numerator * d + base
        c = base + numerator / c
        d = 1.0 / (tiny if abs(d) < tiny else d)
        c = tiny if abs(c) < tiny else c
        change = d * c
        value *= change
        if abs(change - 1.0) < 1e-14:
            return math.exp(-x + a * math.log(x) - math.lgamma(a)) * value
    raise CannotVerify("cannot verify: incomplete gamma calculation did not converge")


def p_from_test_statistic(
    test_family: str,
    statistic: float,
    degrees_of_freedom: int | tuple[int, int] | None,
    tail: str,
) -> float:
    """Return a probability only when family, df and tail are explicit."""
    if not math.isfinite(statistic):
        raise CannotVerify("cannot verify: test statistic is not finite")
    if abs(statistic) > _MAX_P_MAGNITUDE:
        raise CannotVerify("cannot verify: statistic exceeds the verified domain")
    if test_family in {"t", "z"} and tail == "unstated":
        raise CannotVerify("cannot verify: tail convention is unstated")
    if test_family == "t":
        if type(degrees_of_freedom) is not int or degrees_of_freedom < 1:
            raise CannotVerify("cannot verify: t test needs one positive integer df")
        if degrees_of_freedom > _MAX_P_MAGNITUDE:
            raise CannotVerify("cannot verify: df exceeds the verified domain")
        denominator = degrees_of_freedom + statistic * statistic
        two_tailed = _regularized_beta(
            degrees_of_freedom / 2.0,
            0.5,
            degrees_of_freedom / denominator,
            statistic * statistic / denominator,
        )
        if tail == "two-tailed":
            return two_tailed
        if tail == "upper-tail":
            return two_tailed / 2.0 if statistic >= 0 else 1.0 - two_tailed / 2.0
        if tail == "lower-tail":
            return 1.0 - two_tailed / 2.0 if statistic >= 0 else two_tailed / 2.0
    elif test_family == "z":
        if degrees_of_freedom is not None:
            raise CannotVerify("cannot verify: z test does not use degrees of freedom")
        if tail == "two-tailed":
            return math.erfc(abs(statistic) / math.sqrt(2.0))
        if tail == "upper-tail":
            return math.erfc(statistic / math.sqrt(2.0)) / 2.0
        if tail == "lower-tail":
            return math.erfc(-statistic / math.sqrt(2.0)) / 2.0
    elif test_family == "F":
        if (
            not isinstance(degrees_of_freedom, tuple)
            or len(degrees_of_freedom) != 2
            or any(type(value) is not int or value < 1 for value in degrees_of_freedom)
        ):
            raise CannotVerify("cannot verify: F test needs two positive integer dfs")
        if any(value > _MAX_P_MAGNITUDE for value in degrees_of_freedom):
            raise CannotVerify("cannot verify: df exceeds the verified domain")
        if tail not in {"upper-tail", "unstated"} or statistic < 0:
            raise CannotVerify("cannot verify: F probability uses its upper tail")
        df1, df2 = degrees_of_freedom
        denominator = df2 + df1 * statistic
        return _regularized_beta(
            df2 / 2.0,
            df1 / 2.0,
            df2 / denominator,
            df1 * statistic / denominator,
        )
    elif test_family == "chi_square":
        if type(degrees_of_freedom) is not int or degrees_of_freedom < 1:
            raise CannotVerify("cannot verify: chi-square needs one positive integer df")
        if degrees_of_freedom > _MAX_P_MAGNITUDE:
            raise CannotVerify("cannot verify: df exceeds the verified domain")
        if tail not in {"upper-tail", "unstated"} or statistic < 0:
            raise CannotVerify("cannot verify: chi-square probability uses its upper tail")
        return _regularized_gamma_q(degrees_of_freedom / 2.0, statistic / 2.0)
    raise CannotVerify("cannot verify: unsupported test family or tail convention")


def _decimal(value: str) -> tuple[Fraction, int]:
    if not isinstance(value, str) or not _DECIMAL.fullmatch(value):
        raise CannotVerify("cannot verify: reported value is not a plain decimal")
    try:
        parsed = Fraction(value)
    except (ValueError, ZeroDivisionError) as exc:
        raise CannotVerify("cannot verify: reported value is not a plain decimal") from exc
    places = len(value.partition(".")[2])
    if places > 10:
        raise CannotVerify("cannot verify: reported precision exceeds ten decimals")
    return parsed, places


def _rounds_to(value: Fraction, target: Fraction, places: int, rule: str) -> bool:
    """Return whether ``value`` rounds to ``target`` at ``places`` decimals.

    ``half-up`` rounds ties away from zero, so a negative tie rounds down;
    ``half-even`` rounds ties to the even digit; ``truncation`` drops digits
    toward zero.
    """
    scaled = value * 10**places
    expected = target * 10**places
    lower = math.floor(scaled)
    fraction = scaled - lower
    if rule == "half-up":
        rounded = lower + (
            1
            if fraction > Fraction(1, 2)
            or fraction == Fraction(1, 2) and scaled >= 0
            else 0
        )
    elif rule == "half-even":
        rounded = lower + (
            1 if fraction > Fraction(1, 2) or fraction == Fraction(1, 2) and lower % 2 else 0
        )
    elif rule == "truncation":
        rounded = math.trunc(scaled)
    else:
        raise CannotVerify("cannot verify: unsupported rounding rule")
    return rounded == expected


def _rules(rule: str) -> tuple[str, ...]:
    if rule == "unstated":
        return ("half-up", "half-even", "truncation")
    if rule not in {"half-up", "half-even", "truncation"}:
        raise CannotVerify("cannot verify: unsupported rounding rule")
    return (rule,)


def _validate_discrete_inputs(n: int, lower: int, upper: int) -> None:
    if type(n) is not int or n < 1:
        raise CannotVerify("cannot verify: analytic sample size is missing or invalid")
    if type(lower) is not int or type(upper) is not int or lower > upper:
        raise CannotVerify("cannot verify: integer scale support is missing or invalid")


def _reachable_sums(
    target: Fraction, places: int, n: int, lower: int, upper: int, rule: str
) -> list[int]:
    start = max(n * lower, math.floor((target - Fraction(1, 10**places)) * n) - 1)
    stop = min(n * upper, math.ceil((target + Fraction(1, 10**places)) * n) + 1)
    if stop - start > _WORK_BUDGET:
        raise CannotVerify("cannot verify: exact reachability search exceeds its work budget")
    return [total for total in range(start, stop + 1) if _rounds_to(Fraction(total, n), target, places, rule)]


def grim(
    reported_mean: str,
    n: int,
    scale_min: int,
    scale_max: int,
    rounding_rule: str = "unstated",
) -> bool:
    """Check whether a rounded mean is reachable on an integer response scale."""
    _validate_discrete_inputs(n, scale_min, scale_max)
    target, places = _decimal(reported_mean)
    outcomes = {
        bool(_reachable_sums(target, places, n, scale_min, scale_max, rule))
        for rule in _rules(rounding_rule)
    }
    if len(outcomes) != 1:
        raise CannotVerify("cannot verify: result depends on the unstated rounding rule")
    return outcomes.pop()


def _attainable_sums_of_squares(
    n: int, lower: int, upper: int, total: int
) -> frozenset[int]:
    if n == 1:
        return frozenset({total * total}) if lower <= total <= upper else frozenset()
    if upper - lower > 512:
        raise CannotVerify("cannot verify: exact reachability search exceeds its state budget")
    values = tuple(range(lower, upper + 1))
    cache: dict[tuple[int, int, int], frozenset[int]] = {}
    work = 0
    retained = 0

    def visit(index: int, count: int, remaining: int) -> frozenset[int]:
        nonlocal retained, work
        if count == 0:
            return frozenset({0}) if remaining == 0 else frozenset()
        if index == len(values) - 1:
            value = values[index]
            return frozenset({value * value * count}) if remaining == value * count else frozenset()
        key = (index, count, remaining)
        if key in cache:
            return cache[key]
        if len(cache) >= _STATE_BUDGET or retained >= _ELEMENT_BUDGET:
            raise CannotVerify("cannot verify: exact reachability search exceeds its state budget")
        value = values[index]
        results: set[int] = set()
        for chosen in range(count + 1):
            work += 1
            if work > _WORK_BUDGET:
                raise CannotVerify("cannot verify: exact reachability search exceeds its work budget")
            left = count - chosen
            remainder = remaining - chosen * value
            if left and not left * values[index + 1] <= remainder <= left * values[-1]:
                continue
            for subtotal in visit(index + 1, left, remainder):
                results.add(chosen * value * value + subtotal)
        cache[key] = frozenset(results)
        retained += len(cache[key])
        return cache[key]

    return visit(0, n, total)


def _sd_reachable(
    variances: set[Fraction], reported: Fraction, places: int, rule: str
) -> bool:
    if reported < 0:
        return False
    step = Fraction(1, 10**places)
    if rule == "truncation":
        low, high = reported, reported + step
    else:
        low, high = max(Fraction(0), reported - step / 2), reported + step / 2
    for variance in variances:
        if low * low < variance < high * high:
            return True
        if variance == low * low and _rounds_to(low, reported, places, rule):
            return True
        if variance == high * high and _rounds_to(high, reported, places, rule):
            return True
    return False


def grimmer(
    reported_mean: str,
    reported_sd: str,
    n: int,
    scale_min: int,
    scale_max: int,
    *,
    rounding_rule: str = "unstated",
    sd_convention: str = "unstated",
) -> bool:
    """Check joint mean/SD reachability without floating-point rounding."""
    _validate_discrete_inputs(n, scale_min, scale_max)
    if sd_convention == "unstated" and n == 1:
        raise CannotVerify("cannot verify: SD convention is unstated")
    if sd_convention not in {"sample", "population", "unstated"}:
        raise CannotVerify("cannot verify: unsupported SD convention")
    mean, mean_places = _decimal(reported_mean)
    sd, sd_places = _decimal(reported_sd)
    rules = _rules(rounding_rule)
    conventions = ("sample", "population") if sd_convention == "unstated" else (sd_convention,)
    outcomes: set[bool] = set()
    for rule in rules:
        sums = _reachable_sums(mean, mean_places, n, scale_min, scale_max, rule)
        if not sums:
            raise CannotVerify("cannot verify: reported mean is not GRIM-reachable")
        by_convention: dict[str, set[Fraction]] = {name: set() for name in conventions}
        for total in sums:
            for square_sum in _attainable_sums_of_squares(n, scale_min, scale_max, total):
                centered = Fraction(square_sum) - Fraction(total * total, n)
                if "population" in by_convention:
                    by_convention["population"].add(centered / n)
                if "sample" in by_convention:
                    if n < 2:
                        raise CannotVerify("cannot verify: sample SD requires at least two observations")
                    by_convention["sample"].add(centered / (n - 1))
        outcomes.update(
            _sd_reachable(by_convention[name], sd, sd_places, rule) for name in conventions
        )
    if len(outcomes) != 1:
        if sd_convention == "unstated":
            raise CannotVerify("cannot verify: result depends on the unstated SD convention")
        raise CannotVerify("cannot verify: result depends on the unstated rounding rule")
    return outcomes.pop()


def n_from_df(degrees_of_freedom: int, identity: str) -> int:
    """Apply a named, test-specific df identity; never infer the identity."""
    if type(degrees_of_freedom) is not int or degrees_of_freedom < 0:
        raise CannotVerify("cannot verify: degrees of freedom are missing or invalid")
    if identity == "df=N-1":
        return degrees_of_freedom + 1
    if identity == "df=N1+N2-2":
        return degrees_of_freedom + 2
    raise CannotVerify("cannot verify: test-specific identity is missing or unsupported")
