package app.ridebuddy.core.math

import kotlin.math.abs
import kotlin.math.sqrt

/** Immutable 3×3 matrix, row-major. */
data class Mat3(
    val m00: Double, val m01: Double, val m02: Double,
    val m10: Double, val m11: Double, val m12: Double,
    val m20: Double, val m21: Double, val m22: Double,
) {
    operator fun times(v: Vec3) = Vec3(
        m00 * v.x + m01 * v.y + m02 * v.z,
        m10 * v.x + m11 * v.y + m12 * v.z,
        m20 * v.x + m21 * v.y + m22 * v.z,
    )

    fun transpose() = Mat3(m00, m10, m20, m01, m11, m21, m02, m12, m22)

    fun toMatrix(): Matrix = Matrix(3, 3, doubleArrayOf(m00, m01, m02, m10, m11, m12, m20, m21, m22))

    companion object {
        val IDENTITY = Mat3(1.0, 0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0, 1.0)

        /** Skew-symmetric cross-product matrix: skew(a)·b = a × b. */
        fun skew(a: Vec3) = Mat3(0.0, -a.z, a.y, a.z, 0.0, -a.x, -a.y, a.x, 0.0)

        fun outer(a: Vec3, b: Vec3) = Mat3(
            a.x * b.x, a.x * b.y, a.x * b.z,
            a.y * b.x, a.y * b.y, a.y * b.z,
            a.z * b.x, a.z * b.y, a.z * b.z,
        )
    }
}

/**
 * Small dense matrix for Kalman filters and least squares (sizes ≤ ~10). Row-major storage.
 * Operations return new matrices; this is clear and fast enough at the sizes used in core.
 */
class Matrix(val rows: Int, val cols: Int, val data: DoubleArray = DoubleArray(rows * cols)) {
    init {
        require(data.size == rows * cols) { "data size ${data.size} != $rows×$cols" }
    }

    operator fun get(r: Int, c: Int): Double = data[r * cols + c]
    operator fun set(r: Int, c: Int, v: Double) {
        data[r * cols + c] = v
    }

    fun copy() = Matrix(rows, cols, data.copyOf())

    operator fun plus(o: Matrix): Matrix {
        requireSameShape(o)
        return Matrix(rows, cols, DoubleArray(data.size) { data[it] + o.data[it] })
    }

    operator fun minus(o: Matrix): Matrix {
        requireSameShape(o)
        return Matrix(rows, cols, DoubleArray(data.size) { data[it] - o.data[it] })
    }

    operator fun times(s: Double) = Matrix(rows, cols, DoubleArray(data.size) { data[it] * s })

    operator fun times(o: Matrix): Matrix {
        require(cols == o.rows) { "shape mismatch ${rows}×$cols · ${o.rows}×${o.cols}" }
        val out = DoubleArray(rows * o.cols)
        for (i in 0 until rows) {
            for (k in 0 until cols) {
                val a = data[i * cols + k]
                if (a == 0.0) continue
                val rowOff = k * o.cols
                val outOff = i * o.cols
                for (j in 0 until o.cols) out[outOff + j] += a * o.data[rowOff + j]
            }
        }
        return Matrix(rows, o.cols, out)
    }

    fun transpose(): Matrix {
        val out = DoubleArray(data.size)
        for (i in 0 until rows) for (j in 0 until cols) out[j * rows + i] = data[i * cols + j]
        return Matrix(cols, rows, out)
    }

    /** Symmetrise in place: (A + Aᵀ)/2. Keeps covariance matrices numerically symmetric. */
    fun symmetrize(): Matrix {
        require(rows == cols)
        for (i in 0 until rows) for (j in i + 1 until cols) {
            val v = 0.5 * (this[i, j] + this[j, i])
            this[i, j] = v
            this[j, i] = v
        }
        return this
    }

    /** Inverse of a symmetric positive-definite matrix via Cholesky; null if not SPD. */
    fun inverseSpd(): Matrix? {
        require(rows == cols)
        val n = rows
        val l = choleskyLower() ?: return null
        // Invert L (lower triangular), then A⁻¹ = L⁻ᵀ L⁻¹.
        val li = Matrix(n, n)
        for (i in 0 until n) {
            li[i, i] = 1.0 / l[i, i]
            for (j in 0 until i) {
                var s = 0.0
                for (k in j until i) s -= l[i, k] * li[k, j]
                li[i, j] = s / l[i, i]
            }
        }
        return (li.transpose() * li).symmetrize()
    }

    /** Lower-triangular Cholesky factor, or null if the matrix is not positive definite. */
    fun choleskyLower(): Matrix? {
        require(rows == cols)
        val n = rows
        val l = Matrix(n, n)
        for (i in 0 until n) {
            for (j in 0..i) {
                var s = this[i, j]
                for (k in 0 until j) s -= l[i, k] * l[j, k]
                if (i == j) {
                    if (s <= 0.0 || !s.isFinite()) return null
                    l[i, i] = sqrt(s)
                } else {
                    l[i, j] = s / l[j, j]
                }
            }
        }
        return l
    }

    /** Solve A x = b for symmetric positive-definite A. */
    fun solveSpd(b: DoubleArray): DoubleArray? {
        val l = choleskyLower() ?: return null
        val n = rows
        val y = DoubleArray(n)
        for (i in 0 until n) {
            var s = b[i]
            for (k in 0 until i) s -= l[i, k] * y[k]
            y[i] = s / l[i, i]
        }
        val x = DoubleArray(n)
        for (i in n - 1 downTo 0) {
            var s = y[i]
            for (k in i + 1 until n) s -= l[k, i] * x[k]
            x[i] = s / l[i, i]
        }
        return x
    }

    fun isFinite() = data.all { it.isFinite() }

    fun maxAbs() = data.maxOf { abs(it) }

    private fun requireSameShape(o: Matrix) =
        require(rows == o.rows && cols == o.cols) { "shape mismatch ${rows}×$cols vs ${o.rows}×${o.cols}" }

    companion object {
        fun identity(n: Int) = Matrix(n, n).also { for (i in 0 until n) it[i, i] = 1.0 }
        fun diagonal(vararg d: Double) = Matrix(d.size, d.size).also { for (i in d.indices) it[i, i] = d[i] }
        fun column(vararg v: Double) = Matrix(v.size, 1, v.copyOf())
        fun row(vararg v: Double) = Matrix(1, v.size, v.copyOf())
    }
}

/**
 * Eigenvalues of a symmetric 2×2 matrix [[a, b], [b, c]], ascending.
 */
fun symmetricEigen2(a: Double, b: Double, c: Double): Pair<Double, Double> {
    val mean = 0.5 * (a + c)
    val r = sqrt(0.25 * (a - c) * (a - c) + b * b)
    return Pair(mean - r, mean + r)
}
